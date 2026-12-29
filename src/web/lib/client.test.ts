// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebRemoteClient, type ConnectionHandlers } from './client';

const fetchMock = vi.fn();
let workspace = 'one';
let stop = () => {};

function answer(result: unknown, init: { status?: number; headers?: Record<string, string>; error?: object } = {}): Response {
  const { status = 200, headers, error } = init;
  return new Response(JSON.stringify(error ? { ok: false, error } : { ok: true, result }), {
    status, headers: { 'X-Whim-Workspace': workspace, 'X-Whim-Sequence': '7', ...headers },
  });
}

const sentTo = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(path));
const lastBody = () => JSON.parse(fetchMock.mock.calls.at(-1)![1].body);

class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  static get latest() { return FakeSocket.all.at(-1)!; }
  readyState = 1;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  close() { this.readyState = 3; }
  say(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
  /** What whim says first. */
  hello(seq: number, resyncRequired: boolean) { this.say({ type: 'hello', seq, resyncRequired }); }
}

beforeEach(() => {
  vi.useFakeTimers();
  workspace = 'one';
  FakeSocket.all = [];
  fetchMock.mockReset().mockImplementation(async () => answer({ running: true }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('commands', () => {
  it('leaves out arguments that are undefined at the end', async () => {
    const client = new WebRemoteClient();
    await client.invoke('agent:history-page', 'agent-1', undefined);
    expect(lastBody().args).toEqual(['agent-1']);
    await client.invoke('agent:launch-from-comment', 'space', 'Do it', '', {} as never, undefined as never, null);
    expect(lastBody().args).toEqual(['space', 'Do it', '', {}, null, null]);
  });

  it('are meant for the workspace the page was loaded for', async () => {
    const client = new WebRemoteClient();
    await client.checkSession();
    workspace = 'two';
    fetchMock.mockImplementation(async () => answer(null, { status: 409, error: { code: 'workspace_changed', message: 'Reload.' } }));
    await expect(client.invoke('space:list-page')).rejects.toMatchObject({ code: 'workspace_changed' });
    expect(lastBody().workspace).toBe('one');
  });

  it('wait once when whim is busy, but not for long', async () => {
    const client = new WebRemoteClient();
    const busy = (seconds: string) => answer(null, { status: 429, headers: { 'Retry-After': seconds }, error: { code: 'rate_limited', message: 'Wait a moment.' } });
    fetchMock.mockResolvedValueOnce(busy('2')).mockResolvedValueOnce(answer(['space']));
    const result = client.invoke('space:list-page');
    await vi.advanceTimersByTimeAsync(1_900);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toEqual(['space']);

    fetchMock.mockReset().mockResolvedValue(busy('60'));
    await expect(client.invoke('space:list-page')).rejects.toThrow('Wait a moment.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('say why when whim can not be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(new WebRemoteClient().invoke('space:list-page')).rejects.toMatchObject({
      code: 'offline', message: expect.stringContaining("can't be reached"),
    });
  });

  it('send files as bytes, and refuse one that whim would refuse', async () => {
    const client = new WebRemoteClient();
    await client.checkSession();
    const data = new Uint8Array([1, 2, 3]).buffer;
    await client.upload('canvas:paste-file', ['space', 'a.png'], data);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(Object.fromEntries(new URL(url, 'http://whim').searchParams)).toEqual({
      channel: 'canvas:paste-file', args: '["space","a.png"]', workspace: 'one',
    });
    expect(init.body).toBe(data);

    fetchMock.mockClear();
    await expect(client.upload('canvas:paste-file', [], new ArrayBuffer(26 * 1024 * 1024))).rejects.toThrow('25 MB');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('connection', () => {
  function connect() {
    const client = new WebRemoteClient();
    const handlers = {
      onEvent: vi.fn(), onOnline: vi.fn(), onResync: vi.fn(), onSignedOut: vi.fn(), onWorkspaceChanged: vi.fn(),
    } satisfies ConnectionHandlers;
    stop = client.connect(handlers);
    return { client, ...handlers };
  }
  const event = (seq: number) => ({ type: 'event', event: { seq, channel: 'space:deleted', payload: {} } });

  it('picks up where it was cut off, and loads everything again only when events are missing', async () => {
    const { onEvent, onOnline, onResync } = connect();
    FakeSocket.latest.hello(5, true);
    FakeSocket.latest.say(event(6));
    expect([onOnline.mock.calls, onResync.mock.calls.length, onEvent.mock.calls.length]).toEqual([[[true]], 1, 1]);

    FakeSocket.latest.onclose!();
    expect(onOnline).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.latest.url).toContain('lastSeq=6');
    FakeSocket.latest.hello(8, false);
    expect(onResync).toHaveBeenCalledTimes(1);

    // whim was restarted, so its numbers start somewhere else.
    FakeSocket.latest.onclose!();
    await vi.advanceTimersByTimeAsync(1_000);
    FakeSocket.latest.hello(900, true);
    expect(onResync).toHaveBeenCalledTimes(2);
    FakeSocket.latest.onclose!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.latest.url).toContain('lastSeq=900');
  });

  it('keeps trying while whim is away, and less often over time', async () => {
    const { onOnline } = connect();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    FakeSocket.latest.onclose!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sentTo('/api/health').length).toBeGreaterThan(4);
    expect(sentTo('/api/health').length).toBeLessThan(9);
    expect(FakeSocket.all).toHaveLength(1);

    fetchMock.mockImplementation(async () => answer({ running: true }));
    await vi.advanceTimersByTimeAsync(15_000);
    FakeSocket.latest.hello(1, true);
    expect(onOnline).toHaveBeenLastCalledWith(true);
  });

  it('notices a connection that went silent', async () => {
    const { onOnline } = connect();
    FakeSocket.latest.hello(1, true);
    await vi.advanceTimersByTimeAsync(30_000);
    FakeSocket.latest.say({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(44_000);
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onOnline).toHaveBeenLastCalledWith(false);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('reconnects at once when the phone wakes up', async () => {
    connect();
    FakeSocket.latest.hello(1, true);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('says so when this browser was signed out or whim switched workspace, instead of trying forever', async () => {
    const { onSignedOut, onWorkspaceChanged, client } = connect();
    await client.checkSession();
    workspace = 'two';
    FakeSocket.latest.onclose!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onWorkspaceChanged).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(async () => answer(null, { status: 401, error: { code: 'auth_failed', message: 'Sign in.' } }));
    FakeSocket.latest.onclose!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('stops for good when the page is done with it', async () => {
    connect();
    stop();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
