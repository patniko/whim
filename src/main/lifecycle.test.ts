import { EventEmitter } from 'events';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';

type Contents = EventEmitter & { id: number; send: ReturnType<typeof vi.fn>; isDestroyed: () => boolean };
const mock = vi.hoisted(() => ({
  windows: [] as Array<{ isDestroyed: () => boolean; webContents: Contents }>,
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
  ask: vi.fn(),
  app: { on: vi.fn(), relaunch: vi.fn(), exit: vi.fn() },
}));
vi.mock('electron', () => ({
  app: mock.app,
  BrowserWindow: { getAllWindows: () => mock.windows, getFocusedWindow: () => null },
  ipcMain: { on: (channel: string, listener: never) => { mock.listeners.set(channel, listener); } },
}));
vi.mock('./ipc/dialog-utils', () => ({ askUser: mock.ask }));

const stop = vi.fn(async () => {});
let flushEditors: typeof import('./lifecycle').flushEditors;
let prepareShutdown: typeof import('./lifecycle').prepareShutdown;
let quit: typeof import('./lifecycle').quit;
let reopenAfterQuit: typeof import('./lifecycle').reopenAfterQuit;
let markRendererReady: typeof import('./renderer-ready').markRendererReady;

function openWindow(id: number, ready = true): Contents {
  const contents = Object.assign(new EventEmitter(), { id, send: vi.fn(), isDestroyed: () => false });
  mock.windows.push({ isDestroyed: () => false, webContents: contents });
  if (ready) markRendererReady(contents as never);
  return contents;
}

function lastToken(contents: Contents): string {
  return contents.send.mock.calls.filter(([channel]) => channel === 'lifecycle:flush-request').at(-1)![1].token;
}

function acknowledge(contents: Contents, token: string, result: { ok: boolean; error?: string } = { ok: true }) {
  mock.listeners.get('lifecycle:flush-result')!({ sender: contents }, { token, ...result });
}

let panel: Contents;
let canvas: Contents;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.resetModules();
  const lifecycle = await import('./lifecycle');
  ({ flushEditors, prepareShutdown, quit, reopenAfterQuit } = lifecycle);
  ({ markRendererReady } = await import('./renderer-ready'));
  mock.windows.length = 0;
  panel = openWindow(1);
  canvas = openWindow(2);
  lifecycle.installLifecycleHandler(stop);
});
afterEach(() => vi.useRealTimers());

describe('editor flush handshake', () => {
  it('requires the matching token from every editor before completion', async () => {
    let completed = false;
    const flush = flushEditors('quit').then(() => { completed = true; });
    const token = lastToken(panel);
    acknowledge(panel, 'stale');
    acknowledge(panel, token);
    acknowledge(panel, token);
    await Promise.resolve();
    expect(completed).toBe(false);
    acknowledge(canvas, token);
    await flush;
  });

  it('fails, and unlocks the windows, when an editor cannot save', async () => {
    const flush = flushEditors('update');
    const token = lastToken(panel);
    acknowledge(panel, token, { ok: false, error: 'The disk is full.' });
    await expect(flush).rejects.toThrow('The disk is full.');
    expect(canvas.send).toHaveBeenLastCalledWith('lifecycle:flush-released', token);
  });

  it('does not treat an unresponsive editor as saved', async () => {
    const flush = expect(flushEditors('workspace')).rejects.toThrow('not responding');
    await vi.advanceTimersByTimeAsync(15_000);
    await flush;
  });

  it('skips pages that are loading or crash meanwhile', async () => {
    const loading = openWindow(3, false);
    const flush = flushEditors('quit');
    expect(loading.send).not.toHaveBeenCalled();
    acknowledge(panel, lastToken(panel));
    canvas.emit('render-process-gone');
    await flush;
  });

  it('keeps overlapping saves apart', async () => {
    const quit = flushEditors('quit');
    const quitToken = lastToken(canvas);
    const close = flushEditors('quit', [mock.windows[1] as never]);
    acknowledge(canvas, lastToken(canvas));
    await close;
    acknowledge(panel, quitToken);
    acknowledge(canvas, quitToken);
    await quit;
  });
});

describe('shutting down', () => {
  const finish = (error?: string) => {
    acknowledge(panel, lastToken(panel), { ok: !error, error });
    if (!error) acknowledge(canvas, lastToken(canvas));
  };

  it('leaves everything running when the user keeps whim open, and can be tried again', async () => {
    mock.ask.mockResolvedValueOnce(0);
    const first = prepareShutdown('quit');
    expect(prepareShutdown('quit')).toBe(first);
    finish('The disk is full.');
    expect(await first).toBe(false);
    expect(mock.ask.mock.calls[0][1].detail).toContain('The disk is full.');
    expect(stop).not.toHaveBeenCalled();

    const second = quit();
    finish();
    await second;
    expect(stop).toHaveBeenCalledOnce();
    expect(mock.app.exit).toHaveBeenCalledOnce();
    expect(mock.app.relaunch).not.toHaveBeenCalled();
  });

  it('can quit without saving', async () => {
    mock.ask.mockResolvedValueOnce(1);
    const quitting = quit();
    finish('The disk is full.');
    await quitting;
    expect(stop).toHaveBeenCalledOnce();
    expect(mock.app.exit).toHaveBeenCalledOnce();
  });

  it('opens again when the user starts whim while it is quitting', async () => {
    expect(reopenAfterQuit()).toBe(false);
    const quitting = quit();
    expect(reopenAfterQuit()).toBe(true);
    finish();
    await quitting;
    expect(mock.app.relaunch).toHaveBeenCalledOnce();
    // With 0, a waiting update would be installed over the whim that was just opened.
    expect(mock.app.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('does not come back while an update is being installed', async () => {
    const stopping = prepareShutdown('update');
    finish();
    expect(await stopping).toBe(true);
    expect(reopenAfterQuit()).toBe(true);
    const quitEvent = { preventDefault: vi.fn() };
    mock.app.on.mock.calls.find(([event]) => event === 'before-quit')![1](quitEvent);
    expect(quitEvent.preventDefault).not.toHaveBeenCalled();
  });
});
