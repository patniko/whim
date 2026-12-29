import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const app = vi.hoisted(() => ({ workspace: '', sent: [] as unknown[][], running: [] as string[] }));
vi.mock('worker_threads', async original =>
  (await import('../fixtures/real-workers.mjs')).withRealWorkers(await original()));
vi.mock('../ai', () => ({ evaluateRecurrence: vi.fn(async () => ({ should_recur: false })), parseSpaceWithAI: vi.fn(async () => ({ description: '' })), findSimilarSpace: vi.fn() }));
vi.mock('../config', () => ({ getConfigValue: (key: string) => ({ workspace: app.workspace, sessions: {} })[key] }));
vi.mock('../notify', () => ({ notifyAllWindows: (...event: unknown[]) => { app.sent.push(event); } }));
vi.mock('../agent-service', () => ({
  listAgentsPage: async () => ({ items: app.running.map(agentId => ({ agentId })), nextCursor: null }),
  abortAgent: async (agentId: string) => { app.running = app.running.filter(id => id !== agentId); },
  isAgentWorkingIn: () => app.running.length > 0,
}));

import { removeFolder } from '../fixtures/real-workers.mjs';
import {
  closeDatabase, createAgentSession, createSpace, getSpace, initDatabase, prepareSpaceFolder, syncCanvasContent, updateAgentSessionStatus, updateSpace,
} from '../storage';
import { drainGitOperations, getDbPath, getGitSyncStatus, getLogRoot, initWorkspace } from '../workspace';
import { applySpaceUpdate, deleteSpaceFull, unarchiveSpaceFull } from './space-mutations';
import type { Space } from '../../shared/types';

let space: Space;
const isOpen = () => fs.existsSync(path.join(app.workspace, space.folder!, 'canvas.md'));
const isArchived = () => fs.existsSync(path.join(app.workspace, '.whim', 'archive', space.folder!, 'canvas.md'));

beforeEach(async () => {
  app.workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-mutations-'));
  Object.assign(app, { sent: [], running: [] });
  initWorkspace(app.workspace);
  await initDatabase(getDbPath(app.workspace), getLogRoot(app.workspace));
  space = await createSpace({ body: '# Ship it' });
  await prepareSpaceFolder(app.workspace, space.id);
});
afterEach(async () => {
  await drainGitOperations();
  await closeDatabase();
  removeFolder(app.workspace);
});

describe('completing and reopening a space', () => {
  it.each([
    ['unchecking it', () => applySpaceUpdate(space.id, { status: 'captured' })],
    ['restoring it', () => unarchiveSpaceFull(space.id)],
  ])('moves its folder to the archive, and back when %s', async (_how, reopen) => {
    expect(await applySpaceUpdate(space.id, { status: 'done' })).toMatchObject({ status: 'done', completed_at: expect.any(String) });
    expect([isOpen(), isArchived()]).toEqual([false, true]);
    expect(await reopen()).toMatchObject({ status: 'captured', completed_at: null });
    expect([isOpen(), isArchived()]).toEqual([true, false]);
  });

  it('works when Git can not save anything, and says why in the sync status', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: app.workspace });
      execFileSync('git', ['config', 'user.useConfigOnly', 'true'], { cwd: app.workspace });
      execFileSync('git', ['config', 'user.email', ''], { cwd: app.workspace });
      fs.writeFileSync(path.join(app.workspace, '.git', 'index.lock'), '');
      await applySpaceUpdate(space.id, { status: 'done' });
      expect([isOpen(), isArchived()]).toEqual([false, true]);
      await unarchiveSpaceFull(space.id);
      expect([isOpen(), isArchived()]).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(2100);
    } finally { vi.useRealTimers(); }
    await vi.waitFor(async () => expect(await getGitSyncStatus(app.workspace)).toMatchObject({
      problem: 'Another program is using Git in this workspace. Close it and try again.',
    }), 5000);
  });

  it('leaves the folder where a worker is still writing', async () => {
    const now = new Date().toISOString();
    await createAgentSession({
      id: 'worker', session_id: 'session', space_id: `__page__${space.id}/notes`, prompt: '', status: 'running', summary: '', working_dir: null,
      source: 'sdk', persona_handle: null, quoted_text: null, run_location: 'local', created_at: now, updated_at: now,
    });
    await applySpaceUpdate(space.id, { status: 'done' });
    expect([isOpen(), isArchived()]).toEqual([true, false]);
    // Opening a workspace and pulling both tidy up.
    await syncCanvasContent(app.workspace);
    expect([isOpen(), isArchived()]).toEqual([true, false]);
    await updateAgentSessionStatus('worker', 'completed');
    await syncCanvasContent(app.workspace);
    expect([isOpen(), isArchived()]).toEqual([false, true]);
  });

  it('leaves the folder where a worker is writing that is not saved', async () => {
    app.running = ['ephemeral'];
    expect(await applySpaceUpdate(space.id, { status: 'done' })).toMatchObject({ status: 'done' });
    expect([isOpen(), isArchived()]).toEqual([true, false]);
  });

  it('puts a folder back that an older version of whim left in the archive', async () => {
    await applySpaceUpdate(space.id, { status: 'done' });
    await updateSpace(space.id, { status: 'captured' });
    await syncCanvasContent(app.workspace);
    expect([isOpen(), isArchived()]).toEqual([true, false]);
  });
});

describe('deleting a space', () => {
  it.each([false, true])('stops its workers and removes its files (completed: %s)', async completed => {
    if (completed) await applySpaceUpdate(space.id, { status: 'done' });
    app.running = ['one', 'two'];
    expect(await deleteSpaceFull(space.id)).toBe(true);
    expect(app.running).toEqual([]);
    expect(await getSpace(space.id)).toBeNull();
    expect([isOpen(), isArchived()]).toEqual([false, false]);
    expect(app.sent).toContainEqual(['space:deleted', { spaceId: space.id }]);
  });
});
