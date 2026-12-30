import { describe, expect, it, vi } from 'vitest';
import { drainProducers, observeProducer, pauseWorkspaceCommands, runWorkspaceCommand } from './producer-tasks';

describe('workspace commands', () => {
  it('lets the updater drain without waiting for its own command', async () => {
    expect(await runWorkspaceCommand('update:install', async () => {
      await drainProducers(1_000);
      return 'prepared';
    })).toBe('prepared');
  });

  it('refuses commands that use the workspace while it is being replaced', async () => {
    const resume = pauseWorkspaceCommands();
    const quit = pauseWorkspaceCommands();
    for (const channel of ['space:create', 'canvas-artifact:list', 'canvas:write', 'workspace:git-pull', 'app:set-remote']) {
      await expect(runWorkspaceCommand(channel, () => 'ran')).rejects.toThrow('Try again');
    }
    resume();
    resume();
    await expect(runWorkspaceCommand('space:create', () => 'ran')).rejects.toThrow('Try again');
    quit();
    expect(await runWorkspaceCommand('space:create', () => 'ran')).toBe('ran');
  });

  it('keeps settings, sign-in and models working while a workspace opens', async () => {
    const resume = pauseWorkspaceCommands();
    try {
      for (const channel of [
        'settings:get', 'settings:set', 'models:list-detailed', 'auth:get-state', 'auth:sign-in',
        'personas:list', 'profiles:list', 'hotkeys:get', 'storage:status', 'canvas-window:get-always-on-top',
      ]) {
        expect(await runWorkspaceCommand(channel, () => 'ran')).toBe('ran');
      }
    } finally { resume(); }
  });

  it('drains past failed work and gives up on work that never ends', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let finish!: () => void;
    const slow = observeProducer(new Promise<void>(resolve => { finish = resolve; }));
    void observeProducer(Promise.reject(new Error('Offline'))).catch(() => {});

    await drainProducers(20);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 unfinished'));

    const drained = drainProducers(1_000);
    finish();
    await slow;
    await drained;
  });
});
