/*
 * The browser half of whim's API surface.
 *
 * `src/shared/whim-api.ts` defines what the interface can call. This answers
 * it over HTTP and a WebSocket instead of Electron IPC. Both bridges are built
 * from that one definition, so the browser gains whatever the desktop gains.
 */
import type { WebRemoteEvent } from '../../main/web/event-hub';
import type { IpcCommandArgs, IpcCommandChannel } from '../../shared/ipc-contract';
import { canWriteSetting } from '../../shared/settings-access';
import type { CanvasTarget } from '../../shared/types';
import { UPLOAD_CHANNELS, webAccessFor } from '../../shared/web-access';
import type { IpcTransport } from '../../shared/whim-api';
import type { WebRemoteClient } from '../lib/client';

type Listener = (event: unknown, ...args: any[]) => void;

/**
 * Fan events out to the interface's listeners.
 *
 * Electron delivers `(event, ...args)`. No whim code reads that first
 * parameter, so an empty object stands in for it.
 */
class EventRouter {
  private listeners = new Map<string, Set<Listener>>();

  on(channel: string, listener: Listener): void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(listener);
  }

  removeListener(channel: string, listener: Listener): void {
    const set = this.listeners.get(channel);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) this.listeners.delete(channel);
  }

  dispatch(channel: string, args: unknown[]): void {
    const set = this.listeners.get(channel);
    if (!set) return;
    // Copy first: a listener that unsubscribes itself is common (single-shot
    // handlers) and would otherwise mutate the set mid-iteration.
    for (const listener of [...set]) {
      try {
        listener({}, ...args);
      } catch (err) {
        console.error(`[web] listener for ${channel} threw`, err);
      }
    }
  }
}

/** Requests for a canvas window. A page has no other windows, so it shows the canvas itself. */
const CANVAS_WINDOW_CHANNELS = ['canvas-window:open', 'canvas-window:open-new', 'canvas-window:open-page'];

export interface WebTransport {
  transport: IpcTransport;
  /** Feed a server event in; it reaches whichever listeners want it. */
  dispatch: (event: WebRemoteEvent) => void;
}

export function createWebTransport(client: Pick<WebRemoteClient, 'invoke' | 'upload'>): WebTransport {
  const router = new EventRouter();

  const transport: IpcTransport = {
    invoke(channel: string, ...args: any[]): Promise<any> {
      // Two questions that a browser answers better than the computer would.
      if (channel === 'window:get-pinned') return Promise.resolve(false);
      if (channel === 'shell:openExternal') {
        if (/^(https?|mailto):/i.test(args[0])) window.open(args[0], '_blank', 'noopener,noreferrer');
        return Promise.resolve({ ok: true });
      }

      // The server refuses these as well. Asking first saves the round trip.
      if (webAccessFor(channel) !== 'allow' || (channel === 'settings:set' && !canWriteSetting(args[0]))) {
        return unavailable(channel);
      }
      if (UPLOAD_CHANNELS.includes(channel)) {
        return client.upload(channel, args.slice(0, -1), toBytes(channel, args[args.length - 1]));
      }
      return client.invoke(channel as IpcCommandChannel, ...args as IpcCommandArgs<IpcCommandChannel>);
    },

    send(channel: string, ...args: any[]): void {
      // Everything else sent this way moves desktop windows around.
      if (!CANVAS_WINDOW_CHANNELS.includes(channel)) return;
      const { openCanvasTarget } = window as { openCanvasTarget?: (target: CanvasTarget) => Promise<void> };
      openCanvasTarget?.(args[0]).catch((error) => console.error('[web] Canvas could not be opened:', error));
    },

    on: (channel, listener) => router.on(channel, listener),
    removeListener: (channel, listener) => router.removeListener(channel, listener),
    platform: detectPlatform(),
  };

  return {
    transport,
    // Under the name the interface listens to, not the flattened view that the
    // phone client reads.
    dispatch: ({ source }) => router.dispatch(source.channel, source.args),
  };
}

/** The interface passes files as a list of bytes and recordings as a list of samples. */
function toBytes(channel: string, data: ArrayLike<number>): ArrayBuffer {
  return (channel === 'voice:transcribe' ? Float32Array.from(data) : Uint8Array.from(data)).buffer;
}

/**
 * The renderer uses the platform only for adaptive styling and shortcut
 * labels, so the browser's best guess is good enough — and reporting the
 * *viewing* device is more useful here than reporting the host it connects to.
 */
function detectPlatform(): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  if (/Mac|iPhone|iPad|iPod/i.test(ua)) return 'darwin';
  if (/Win/i.test(ua)) return 'win32';
  return 'linux';
}

/**
 * Reject, but count the rejection as already observed.
 *
 * The renderer was written against a desktop where every channel exists, so it
 * makes some calls on startup without looking at the result. Those would each
 * surface as an "Uncaught (in promise)" error and bury the failures that
 * matter. Callers that do wait for the answer still get the error.
 */
function unavailable(channel: string): Promise<never> {
  console.debug(`[web] ${channel} is not available in a browser`);
  const rejected = Promise.reject(new Error('This only works in the desktop app.'));
  rejected.catch(() => { /* observed */ });
  return rejected;
}
