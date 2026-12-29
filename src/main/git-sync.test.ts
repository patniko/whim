import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const git = vi.hoisted(() => ({
  fetch: vi.fn(async () => {}),
  status: vi.fn(async () => ({ available: true, branch: 'main', ahead: 0, behind: 0 })),
  notify: vi.fn(),
}));
vi.mock('./config', () => ({ getConfigValue: () => '/work' }));
vi.mock('./notify', () => ({ notifyAllWindows: git.notify }));
vi.mock('./workspace', () => ({ gitFetchOrigin: git.fetch, getGitSyncStatus: git.status, cancelGitPolling: () => {} }));
import { refreshGitSync, startGitSync, stopGitSync } from './git-sync';

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); });
afterEach(() => { stopGitSync(); vi.useRealTimers(); });

it('keeps one check a minute however often the user pushes', async () => {
  startGitSync();
  for (let i = 0; i < 5; i++) {
    refreshGitSync();
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(git.notify).toHaveBeenCalledOnce();
  git.fetch.mockClear();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(git.fetch).toHaveBeenCalledOnce();
});

it('goes on checking when it restarts while a check is still running', async () => {
  git.fetch.mockReturnValueOnce(new Promise(() => {}));
  startGitSync();
  await vi.advanceTimersByTimeAsync(2_000);
  startGitSync();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(git.notify).toHaveBeenCalledOnce();
});
