import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateState } from '../shared/types';

const mocks = await vi.hoisted(async () => {
  const { EventEmitter } = await import('events');
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: true, checkForUpdates: vi.fn(async () => null), downloadUpdate: vi.fn(async () => []), quitAndInstall: vi.fn(),
  });
  return {
    updater,
    systemUpdater: new EventEmitter(),
    handlers: new Map<string, () => unknown>(),
    announced: [] as UpdateState[],
    panel: { destroy: vi.fn() },
    prepareShutdown: vi.fn(async () => true),
    startAgain: vi.fn(),
    askUser: vi.fn(async (_win: null, _question: { detail: string }) => 0),
  };
});
vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0', getPath: () => '/user' },
  autoUpdater: mocks.systemUpdater,
  BrowserWindow: { getAllWindows: () => [mocks.panel] },
  shell: {},
}));
vi.mock('electron-updater', () => ({ autoUpdater: mocks.updater }));
vi.mock('electron-log/main', () => ({ default: { info: () => {}, error: () => {}, transports: { file: {}, console: {} } } }));
vi.mock('./config', () => ({ getConfigValue: () => true }));
vi.mock('./lifecycle', () => ({ prepareShutdown: mocks.prepareShutdown, startAgain: mocks.startAgain }));
vi.mock('./ipc/dialog-utils', () => ({ askUser: mocks.askUser }));
vi.mock('./ipc/registry', () => ({
  registerIpcHandler: (channel: string, handler: () => unknown) => { mocks.handlers.set(channel, handler); },
}));
vi.mock('./notify', () => ({ notifyAllWindows: (_channel: string, state: UpdateState) => { mocks.announced.push(state); } }));

const platform = process.platform;
const run = (channel: string) => mocks.handlers.get(channel)!();
const status = () => (run('update:get-state') as UpdateState).status;

async function start(on: NodeJS.Platform): Promise<void> {
  Object.defineProperty(process, 'platform', { value: on });
  const service = await import('./update-service');
  service.registerUpdateHandlers();
  await service.initAutoUpdater();
  mocks.updater.emit('checking-for-update');
  mocks.updater.emit('update-available', { version: '1.1.0' });
  mocks.updater.emit('update-downloaded', { version: '1.1.0' });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.clearAllMocks();
  mocks.updater.removeAllListeners();
  mocks.systemUpdater.removeAllListeners();
  mocks.announced.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', { value: platform });
});

it('is ready on a Mac only once the system has accepted the download', async () => {
  await start('darwin');
  expect(status()).toBe('downloading');
  await run('update:install');
  expect(mocks.prepareShutdown).not.toHaveBeenCalled();
  mocks.systemUpdater.emit('update-downloaded');
  expect(run('update:get-state')).toMatchObject({ status: 'downloaded', version: '1.1.0' });
});

it('keeps an update that is ready, whoever asks for another check', async () => {
  await start('win32');
  mocks.updater.checkForUpdates.mockClear();
  mocks.announced.length = 0;
  await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
  expect(mocks.announced).toEqual([]);
  run('update:check');
  expect(mocks.announced.map(state => state.status)).toEqual(['downloaded']); // Settings is waiting for an answer.
  expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
});

describe('installing', () => {
  it('leaves everything as it is when the user would rather keep whim open', async () => {
    await start('win32');
    mocks.prepareShutdown.mockResolvedValueOnce(false);
    await run('update:install');
    expect(mocks.panel.destroy).not.toHaveBeenCalled();
    expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(status()).toBe('downloaded');
  });

  it('closes every window first, since one that hides instead would keep whim from quitting', async () => {
    await start('win32');
    await run('update:install');
    expect(mocks.panel.destroy.mock.invocationCallOrder[0]).toBeLessThan(mocks.updater.quitAndInstall.mock.invocationCallOrder[0]);
    expect(mocks.startAgain).not.toHaveBeenCalled();
  });

  it.each<[string, () => unknown]>([
    ['reports an error', () => mocks.updater.emit('error', new Error('ENOSPC: no space left on device'))],
    ['never happens', () => vi.advanceTimersByTimeAsync(5 * 60_000)],
  ])('explains itself and starts whim again when it %s', async (_how, fail) => {
    await start('win32');
    await run('update:install');
    fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.askUser.mock.calls[0][1].detail).toContain('whim will start again without it.');
    expect(mocks.startAgain).toHaveBeenCalledOnce();
  });
});
