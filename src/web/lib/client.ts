import type { IpcCommandArgs, IpcCommandChannel, IpcCommandResult } from '../../shared/ipc-contract';
import type { WebRemoteEvent } from '../../main/web/event-hub';
import { MAX_UPLOAD_BYTES } from '../../shared/web-access';

/** Why whim didn't do something. `message` is written for the user unless the code is `request_failed`. */
export class WebRemoteError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'WebRemoteError';
  }
}

export interface ConnectionHandlers {
  onEvent(event: WebRemoteEvent): void;
  /** Whether events are arriving. */
  onOnline(online: boolean): void;
  /** Events were missed, so what is on screen may be out of date. Also called on the first connection. */
  onResync(): void;
  /** This browser was signed out, here or in Settings. */
  onSignedOut(): void;
  /** whim shows another workspace than the one this page was loaded for. */
  onWorkspaceChanged(): void;
}

interface Envelope {
  ok?: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
}

const WORKSPACE_HEADER = 'X-Whim-Workspace';
const SEQUENCE_HEADER = 'X-Whim-Sequence';
/** The server sends something every 30 seconds, so longer silence means the connection is dead. */
const SILENCE_LIMIT_MS = 45_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;
/** Longer waits are reported instead: someone is looking at the screen. */
const MAX_RATE_LIMIT_WAIT_MS = 5_000;

export class WebRemoteClient {
  /** The workspace this page was loaded for. Everything it sends is meant for that one only. */
  private workspace: string | null = null;
  /** Highest event number seen, so a reconnect can ask for just the gap. */
  private lastSeq = 0;
  private handlers: ConnectionHandlers | null = null;

  /** Exchange the pairing token for a session cookie, so the token never has to be kept. */
  async pair(token: string): Promise<void> {
    const res = await this.request('/api/session', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    await readEnvelope(res);
    this.workspace = res.headers.get(WORKSPACE_HEADER);
  }

  /** Whether this browser is still signed in. Throws when whim can't be reached. */
  async checkSession(): Promise<boolean> {
    const res = await this.request('/api/health');
    if (res.status === 401) return false;
    await readEnvelope(res);
    const workspace = res.headers.get(WORKSPACE_HEADER);
    if (this.workspace === null) this.workspace = workspace;
    else if (workspace !== this.workspace) this.handlers?.onWorkspaceChanged();
    return true;
  }

  async signOut(): Promise<void> {
    await this.request('/api/session', { method: 'DELETE' });
  }

  async invoke<C extends IpcCommandChannel>(channel: C, ...args: IpcCommandArgs<C>): Promise<IpcCommandResult<C>> {
    return (await this.invokeAt(channel, ...args)).result;
  }

  /** As `invoke`, with the number of the last event that the answer already includes. */
  async invokeAt<C extends IpcCommandChannel>(
    channel: C, ...args: IpcCommandArgs<C>
  ): Promise<{ result: IpcCommandResult<C>; seq: number }> {
    // JSON turns `undefined` into `null`, which a handler doesn't treat as "left out".
    const sent: unknown[] = [...args];
    while (sent.length > 0 && sent[sent.length - 1] === undefined) sent.pop();
    const answer = await this.call('/api/invoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, args: sent, workspace: this.workspace }),
    });
    return answer as { result: IpcCommandResult<C>; seq: number };
  }

  /** Run a command whose last argument is a file or recording, sent as bytes. */
  async upload(channel: string, args: unknown[], data: ArrayBuffer): Promise<unknown> {
    if (data.byteLength > MAX_UPLOAD_BYTES) {
      throw new WebRemoteError('body_too_large', `Too large. The limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
    }
    const query = new URLSearchParams({ channel, args: JSON.stringify(args), workspace: this.workspace ?? '' });
    const answer = await this.call(`/api/upload?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: data,
    });
    return answer.result;
  }

  private async call(url: string, init: RequestInit): Promise<{ result: unknown; seq: number }> {
    let res = await this.request(url, init);
    if (res.status === 429) {
      // whim refuses before running anything, so asking once more is safe.
      const wait = Number(res.headers.get('Retry-After') || NaN) * 1000;
      if (wait <= MAX_RATE_LIMIT_WAIT_MS) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        res = await this.request(url, init);
      }
    }
    if (res.status === 401) this.handlers?.onSignedOut();
    try {
      const { result } = await readEnvelope(res);
      return { result, seq: Number(res.headers.get(SEQUENCE_HEADER)) };
    } catch (error) {
      if (error instanceof WebRemoteError && error.code === 'workspace_changed') this.handlers?.onWorkspaceChanged();
      throw error;
    }
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await fetch(url, { credentials: 'same-origin', ...init });
    } catch {
      throw new WebRemoteError('offline', "whim can't be reached. Check that your computer is on and connected.");
    }
  }

  /** Follow what happens in whim until the returned function is called, reconnecting whenever needed. */
  connect(handlers: ConnectionHandlers): () => void {
    this.handlers = handlers;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryMs = FIRST_RETRY_MS;
    let lastHeard = 0;
    let stopped = false;

    const schedule = (run: () => void, ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(run, ms);
    };

    /** Forget the socket at once. A dead one can take minutes to report that it closed. */
    const drop = () => {
      if (!socket) return;
      socket.onmessage = null;
      socket.onclose = null;
      socket.close();
      socket = null;
    };

    const lost = () => {
      drop();
      handlers.onOnline(false);
      schedule(() => { void retry(); }, retryMs);
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    };

    const retry = async () => {
      // A refused connection doesn't say why, so ask first.
      try {
        const signedIn = await this.checkSession();
        if (stopped || socket) return;
        if (signedIn) open();
        else handlers.onSignedOut();
      } catch {
        if (!stopped && !socket) lost();
      }
    };

    const open = () => {
      const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const current = new WebSocket(`${scheme}//${window.location.host}/api/events?lastSeq=${this.lastSeq}`);
      socket = current;
      current.onclose = lost;
      current.onmessage = (message) => {
        lastHeard = Date.now();
        schedule(lost, SILENCE_LIMIT_MS);
        const data = JSON.parse(String(message.data)) as
          | { type: 'hello'; seq: number; resyncRequired: boolean }
          | { type: 'event'; event: WebRemoteEvent }
          | { type: 'ping' };
        if (data.type === 'hello') {
          retryMs = FIRST_RETRY_MS;
          handlers.onOnline(true);
          if (data.resyncRequired) {
            this.lastSeq = data.seq;
            handlers.onResync();
          }
        } else if (data.type === 'event') {
          this.lastSeq = Math.max(this.lastSeq, data.event.seq);
          handlers.onEvent(data.event);
        }
      };
      schedule(lost, SILENCE_LIMIT_MS);
    };

    // A phone stops everything while the page is in the background, and often
    // the connection with it. Don't wait for a timer to notice.
    const wake = () => {
      if (document.visibilityState === 'hidden') return;
      if (socket?.readyState === WebSocket.OPEN && Date.now() - lastHeard < SILENCE_LIMIT_MS) return;
      retryMs = FIRST_RETRY_MS;
      drop();
      schedule(() => { void retry(); }, 0);
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);

    open();
    return () => {
      stopped = true;
      this.handlers = null;
      clearTimeout(timer);
      drop();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }
}

async function readEnvelope(res: Response): Promise<Envelope> {
  const body = await res.json().catch(() => null) as Envelope | null;
  if (res.ok && body?.ok) return body;
  throw new WebRemoteError(
    body?.error?.code ?? 'request_failed',
    body?.error?.message ?? `whim is not available right now (${res.status}).`,
  );
}
