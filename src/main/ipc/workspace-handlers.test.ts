import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The parts of whim around a switch, reduced to what can go wrong in them. */
const world = vi.hoisted(() => ({
  userData: '',
  handlers: new Map<string, (event: unknown, ...args: any[]) => unknown>(),
  /** What starts and stops, in order. */
  log: [] as string[],
  database: null as string | null,
  /** Folders whose database can't be opened. */
  broken: new Set<string>(),
  /** What the user answers to each message, and the folders they pick. */
  answers: [] as Array<number | (() => number)>,
  picks: [] as string[],
}));
const mocks = vi.hoisted(() => ({
  askUser: vi.fn(async (_win: unknown, _question: { message: string; detail?: string }) => {
    const answer = world.answers.shift() ?? 0;
    return typeof answer === 'function' ? answer() : answer;
  }),
  flushEditors: vi.fn(async (_reason: string, _windows: unknown[]) => () => {}),
  notify: vi.fn(),
  restoreWatchers: vi.fn(async () => {}),
  shutdownCopilot: vi.fn(async () => { world.log.push('stop Copilot'); }),
  startScheduler: vi.fn(async () => { world.log.push('start scheduler'); }),
  startSkillWatcher: vi.fn(async () => {}),
  syncWebRemoteServer: vi.fn(async () => {}),
  closeWorkspaceWindows: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => world.userData },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  ipcMain: { handle: (channel: string, handler: never) => { world.handlers.set(channel, handler); }, on: vi.fn() },
  shell: { openExternal: mocks.openExternal, openPath: vi.fn() },
}));
vi.mock('../storage', () => ({
  isInitialized: () => world.database !== null,
  getStorageGeneration: () => 0,
  getStorageReadiness: () => ({ state: world.database ? 'ready' : 'closed', generation: 0, pending: 0, indexing: false }),
  initWorkspace: async () => {},
  initDatabase: async (file: string) => {
    const dir = path.dirname(path.dirname(file));
    if (world.broken.has(dir)) throw new Error('EACCES: permission denied');
    world.database = dir;
    world.log.push(`open ${path.basename(dir)}`);
  },
  closeDatabase: async () => {
    if (world.database) world.log.push(`close ${path.basename(world.database)}`);
    world.database = null;
  },
  mergeSessionIds: async () => {},
  syncCanvasContent: async () => { throw new Error('The index is broken'); },
  withWorkspaceContext: (run: () => unknown) => run(),
}));
vi.mock('../workspace', () => ({
  getDbPath: (dir: string) => path.join(dir, '.whim', 'whim.db'),
  getLogRoot: (dir: string) => path.join(dir, '.whim', 'events'),
  getDefaultProfileName: async (dir: string) => path.basename(dir),
  commitNow: async () => {},
  drainGitOperations: async () => {},
}));
vi.mock('../agent-service', () => ({
  stopWorkspaceAgents: async () => { world.log.push('stop workers'); },
  clearWorkspaceAgentState: () => {}, reconcileStaleAgents: async () => {},
  startCliExitMonitor: () => {}, stopCliExitMonitor: () => {},
}));
vi.mock('../ai', () => ({
  shutdownCopilot: mocks.shutdownCopilot,
  initCopilot: async () => { world.log.push('start Copilot'); },
}));
vi.mock('../services/scheduler', () => ({ startScheduler: mocks.startScheduler, stopScheduler: () => {} }));
vi.mock('../cloud-agent-poller', () => ({ restoreActiveCloudPollers: async () => {}, stopAllCloudPollers: () => {} }));
vi.mock('../skill-watcher', () => ({ startSkillWatcher: mocks.startSkillWatcher, stopSkillWatcher: () => {} }));
vi.mock('../storage-maintenance', () => ({ startStorageMaintenance: () => {}, stopStorageMaintenance: () => {} }));
vi.mock('../git-sync', () => ({ startGitSync: () => {}, stopGitSync: () => {}, refreshGitSync: () => {} }));
vi.mock('../canvas-watcher', () => ({ stopAllWatchers: () => mocks.restoreWatchers }));
vi.mock('../canvas/artifact-window', () => ({ closeAllArtifactWindows: () => {} }));
vi.mock('../window-manager', () => ({ closeWorkspaceWindows: mocks.closeWorkspaceWindows, getMainWindow: () => null }));
vi.mock('../web/server', () => ({ syncWebRemoteServer: mocks.syncWebRemoteServer }));
vi.mock('../voice', () => ({ transcribeAudio: async () => '' }));
vi.mock('../notify', () => ({ notifyAllWindows: mocks.notify }));
vi.mock('../lifecycle', () => ({ flushEditors: mocks.flushEditors }));
vi.mock('./dialog-utils', () => ({
  askUser: mocks.askUser,
  showOpenDialog: async () => {
    const dir = world.picks.shift();
    return { canceled: !dir, filePaths: dir ? [dir] : [] };
  },
}));

let config: typeof import('../config');
let workspaces: typeof import('../open-workspace');
let handlers: typeof import('./workspace-handlers');
let root: string;

const invoke = (channel: string, ...args: unknown[]): any => world.handlers.get(channel)!({ sender: {} }, ...args);
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const messages = () => mocks.askUser.mock.calls.map(([, question]) => question.message);
const status = async () => (await invoke('storage:status')).state;

function folder(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Profiles for these folders, the first of them open. */
async function start(...names: string[]): Promise<void> {
  for (const name of names) config.upsertProfileForPath(folder(name));
  config.setActiveProfile(config.getProfiles()[0].id);
  await handlers.recoverWorkspace();
  await settle();
  world.log.length = 0;
  vi.clearAllMocks();
}
const profile = (name: string) => config.getProfiles().find(({ path: dir }) => path.basename(dir) === name)!;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-workspaces-'));
  Object.assign(world, { userData: folder('user-data'), database: null, log: [], answers: [], picks: [], broken: new Set() });
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.resetModules();
  config = await import('../config');
  workspaces = await import('../open-workspace');
  handlers = await import('./workspace-handlers');
  config.loadConfig();
  handlers.registerWorkspaceHandlers();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('switching workspaces', () => {
  it('closes one before it opens the next, and tells the windows', async () => {
    await start('work', 'home');
    expect(await invoke('profiles:activate', profile('home').id)).toEqual({ ok: true });
    await settle();
    expect(world.log).toEqual(['stop workers', 'stop Copilot', 'close work', 'open home', 'start scheduler', 'start Copilot']);
    expect(config.getConfigValue('workspace')).toBe(profile('home').path);
    expect(mocks.closeWorkspaceWindows).toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith('workspace:changed', profile('home').path);
    expect(mocks.notify).toHaveBeenCalledWith('profiles:changed', expect.objectContaining({ activeProfileId: profile('home').id }));
  });

  it('leaves everything alone when a window cannot save', async () => {
    await start('work', 'home');
    mocks.flushEditors.mockRejectedValueOnce(new Error('The disk is full.'));
    expect((await invoke('profiles:activate', profile('home').id)).ok).toBe(false);
    expect(world.log).toEqual([]);
    expect(mocks.askUser.mock.calls[0][1]).toMatchObject({ message: "whim can't open “home”", detail: "Some changes aren't saved. The disk is full." });
    expect(config.getConfigValue('workspace')).toBe(profile('work').path);
  });

  it('goes back to the workspace that was open when the next one fails', async () => {
    await start('work', 'home');
    world.broken.add(profile('home').path);
    expect((await invoke('profiles:activate', profile('home').id)).ok).toBe(false);
    await settle();
    expect(world.database).toBe(profile('work').path);
    expect(config.getActiveProfileId()).toBe(profile('work').id);
    expect(mocks.restoreWatchers).toHaveBeenCalledOnce();
    expect(world.log).toContain('start Copilot');
    expect(await status()).toBe('ready');
    const { runWorkspaceCommand } = await import('../producer-tasks');
    expect(await runWorkspaceCommand('space:list', () => 'works')).toBe('works');
  });

  it('offers to try again when there is no going back either', async () => {
    await start('work', 'home');
    world.broken = new Set([profile('work').path, profile('home').path]);
    world.answers = [0, () => { world.broken.clear(); return 0; }];
    await invoke('profiles:activate', profile('home').id);
    await settle();
    expect(messages()).toEqual(["whim can't open “home”", "whim can't open your workspace"]);
    expect(world.database).toBe(profile('work').path);
    expect(await status()).toBe('ready');
  });

  it('handles one switch at a time', async () => {
    await start('one', 'two', 'three');
    const steps = () => world.log.splice(0).filter(entry => /^(open|close)/.test(entry));
    await Promise.all([invoke('profiles:activate', profile('two').id), invoke('profiles:activate', profile('three').id)]);
    const [first, second, third, fourth] = steps(); // Either can be first.
    expect(first).toBe('close one');
    expect(second).toMatch(/^open/);
    expect(third).toBe(second.replace('open', 'close'));
    expect(fourth).toMatch(/^open/);

    await invoke('profiles:activate', profile('one').id);
    steps();
    await Promise.all([invoke('profiles:cycle'), invoke('profiles:cycle')]); // A double click on the logo.
    expect(steps()).toEqual(['close one', 'open two']);
  });

  it('does not restart Copilot when the first workspace opens, and starts remote web access', async () => {
    world.picks = [folder('first')];
    expect(await invoke('workspace:select')).toEqual({ selected: true, path: path.join(root, 'first') });
    expect(world.log).toEqual(['open first', 'start scheduler']);
    expect(mocks.syncWebRemoteServer).toHaveBeenCalledOnce();
  });
});

describe('schedules', () => {
  // The scheduler switches off the schedule of a skill that isn't in the index.
  it('only run once the skills are indexed', async () => {
    await start('work', 'home');
    let indexed!: () => void;
    mocks.startSkillWatcher.mockReturnValueOnce(new Promise<void>(resolve => { indexed = resolve; }));
    await invoke('profiles:activate', profile('home').id);
    await settle();
    expect(mocks.startScheduler).not.toHaveBeenCalled();
    indexed();
    await settle();
    expect(mocks.startScheduler).toHaveBeenCalledOnce();
  });

  it('do not run when the skills could not be indexed, or belong to a workspace that is closed again', async () => {
    await start('work', 'home');
    mocks.startSkillWatcher.mockRejectedValueOnce(new Error('The index is broken'));
    await invoke('profiles:activate', profile('home').id);
    await settle();

    let indexed!: () => void;
    mocks.startSkillWatcher.mockReturnValueOnce(new Promise<void>(resolve => { indexed = resolve; }));
    await invoke('profiles:activate', profile('work').id);
    await invoke('workspace:clear');
    indexed();
    await settle();
    expect(mocks.startScheduler).not.toHaveBeenCalled();
  });
});

describe('a workspace that cannot be opened', () => {
  it('stays in the settings, and opens once its folder is back', async () => {
    const dir = path.join(root, 'drive', 'notes');
    config.setActiveProfile(config.upsertProfileForPath(dir).id);
    world.answers = [2];
    await handlers.recoverWorkspace();
    expect(mocks.askUser.mock.calls[0][1].detail).toMatch(/drive.*notes[\s\S]*connect the drive/);
    expect(config.getConfigValue('workspace')).toBe(dir);
    expect(await status()).toBe('failed');
    expect(fs.existsSync(dir)).toBe(false);

    fs.mkdirSync(dir, { recursive: true });
    await handlers.recoverWorkspace(); // The panel was opened again.
    expect(mocks.askUser).toHaveBeenCalledOnce();
    expect(world.database).toBe(dir);
    expect(await status()).toBe('ready');
  });

  it('can be replaced by another folder', async () => {
    config.setActiveProfile(config.upsertProfileForPath(path.join(root, 'gone')).id);
    world.answers = [1];
    world.picks = [folder('new')];
    await handlers.recoverWorkspace();
    expect(world.database).toBe(path.join(root, 'new'));
    expect(config.getActiveProfileId()).toBe(profile('new').id);
    expect(config.getProfiles()).toHaveLength(2);
  });

  it('is not added as a profile', async () => {
    await start('work');
    world.picks = [folder('locked')];
    world.broken.add(path.join(root, 'locked'));
    expect(await invoke('profiles:add')).toEqual({ added: false, profileId: null });
    expect(config.getProfiles().map(({ path: dir }) => path.basename(dir))).toEqual(['work']);
  });
});

describe('profiles', () => {
  it('skips missing folders when cycling, and says so', async () => {
    await start('one', 'two', 'three');
    fs.rmSync(profile('two').path, { recursive: true });
    expect(await invoke('profiles:cycle')).toEqual({
      ok: true, profileId: profile('three').id, message: "Skipped “two”. The folder can't be found.",
    });
    fs.rmSync(profile('one').path, { recursive: true });
    expect(await invoke('profiles:cycle')).toEqual({
      ok: false, message: "Can't switch to “one”, “two”. The folder can't be found.",
    });
    expect(world.database).toBe(profile('three').path);
  });

  it('reports a missing folder, and can be tried again', async () => {
    await start('one', 'two');
    fs.rmSync(profile('two').path, { recursive: true });
    expect(await invoke('profiles:activate', profile('two').id)).toEqual({ ok: false, error: 'missing_path' });
    folder('two');
    expect(await invoke('profiles:activate', profile('two').id)).toEqual({ ok: true });
  });

  it('switches to the next available one when the active one is removed, or to a fresh start', async () => {
    await start('one', 'two', 'three');
    fs.rmSync(profile('two').path, { recursive: true });
    await invoke('profiles:remove', profile('one').id);
    expect(world.database).toBe(profile('three').path);
    await invoke('profiles:remove', profile('three').id);
    expect(world.database).toBeNull();
    expect(config.getConfigValue('workspace')).toBeNull();
    expect(mocks.notify).toHaveBeenCalledWith('workspace:changed', null);
  });
});

it('closes for good even if Copilot never stops', async () => {
  await start('work', 'home');
  vi.useFakeTimers();
  try {
    mocks.shutdownCopilot.mockReturnValueOnce(new Promise(() => {}));
    const closed = workspaces.closeWorkspaceForQuit();
    await vi.advanceTimersByTimeAsync(10_000);
    await closed;
    expect(world.database).toBeNull();
    await expect(workspaces.switchWorkspace(profile('home').path, profile('home').id)).rejects.toThrow('whim is closing.');
  } finally {
    vi.useRealTimers();
  }
});

it('only opens web and mail addresses', async () => {
  await invoke('shell:openExternal', 'https://github.com');
  await expect(invoke('shell:openExternal', 'file:///Applications/Calculator.app')).rejects.toThrow('web and mail');
  expect(mocks.openExternal.mock.calls).toEqual([['https://github.com']]);
});
