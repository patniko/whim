import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const app = vi.hoisted(() => ({ workspace: '', sent: [] as unknown[][] }));
vi.mock('worker_threads', async original =>
  (await import('../fixtures/real-workers.mjs')).withRealWorkers(await original()));
vi.mock('../ai', () => ({ evaluateRecurrence: vi.fn() }));
vi.mock('../config', () => ({ getConfigValue: (key: string) => ({ workspace: app.workspace, sessions: {} })[key] }));
vi.mock('../notify', () => ({ notifyAllWindows: (...event: unknown[]) => { app.sent.push(event); } }));

import { evaluateRecurrence } from '../ai';
import { removeFolder } from '../fixtures/real-workers.mjs';
import { closeDatabase, createSpace, getSpace, initDatabase, listActivityPage, prepareSpaceFolder, updateSpace } from '../storage';
import { drainGitOperations, getDbPath, getLogRoot, initWorkspace } from '../workspace';
import { dismissRecurrence, handleRecurrence } from './recurrence';
import { completeSpace } from './space-status';
import type { Space } from '../../shared/types';

const weekly = { should_recur: true, reasoning: 'Weekly', next_due: '2026-01-22', next_due_utc: '2026-01-22T00:00:00Z' };
const openFolder = (space: Space) => path.join(app.workspace, space.folder!);
const events = () => app.sent.filter(([channel]) => String(channel).startsWith('space:recurrence'));
const completions = async () => (await listActivityPage({ dayStart: '2000-01-01T00:00:00.000Z', weekStart: '2000-01-01T00:00:00.000Z' })).closedCounts?.total;

let completed: Space;
beforeEach(async () => {
  app.workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-recurrence-'));
  app.sent.length = 0;
  initWorkspace(app.workspace);
  await initDatabase(getDbPath(app.workspace), getLogRoot(app.workspace));
  const { id } = await createSpace({ body: '# Water the plants' });
  await prepareSpaceFolder(app.workspace, id);
  const space = (await updateSpace(id, { due_at: '2026-01-15', due_at_utc: '2026-01-15T00:00:00Z' }))!;
  completed = (await completeSpace(space, {}))!;
  expect(fs.existsSync(openFolder(completed))).toBe(false);
  vi.mocked(evaluateRecurrence).mockResolvedValue(weekly);
});
afterEach(async () => {
  vi.useRealTimers();
  await dismissRecurrence(completed.id);
  await drainGitOperations();
  await closeDatabase();
  removeFolder(app.workspace);
});

describe('a recurring space', () => {
  it('comes back with its next date and its folder, even if whim quits right away', async () => {
    await handleRecurrence(completed);
    expect(events()).toEqual([['space:recurrence', { spaceId: completed.id, result: weekly }]]);
    await closeDatabase();
    await initDatabase(getDbPath(app.workspace), getLogRoot(app.workspace));
    expect(await getSpace(completed.id)).toMatchObject({
      status: 'captured', due_at: '2026-01-22', due_at_utc: '2026-01-22T00:00:00Z', completed_at: null, recurrence: JSON.stringify(weekly),
    });
    expect(fs.existsSync(path.join(openFolder(completed), 'canvas.md'))).toBe(true);
    expect(await completions()).toBe(1);
  });

  it('stays completed when the user takes that back', async () => {
    await handleRecurrence(completed);
    await dismissRecurrence(completed.id);
    const { updated_at: _changed, ...asItWas } = completed;
    expect(await getSpace(completed.id)).toMatchObject(asItWas);
    expect(fs.existsSync(openFolder(completed))).toBe(false);
    expect(await completions()).toBe(1);
    expect(events().at(-1)).toEqual(['space:recurrence-applied', { spaceId: completed.id }]);
  });

  it('stops offering to undo it after a few seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await handleRecurrence(completed);
    await vi.advanceTimersByTimeAsync(4900);
    expect(events()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(events().at(-1)).toEqual(['space:recurrence-applied', { spaceId: completed.id }]);
    await dismissRecurrence(completed.id);
    expect(await getSpace(completed.id)).toMatchObject({ status: 'captured' });
  });

  it.each([
    ['does not recur', async () => ({ ...weekly, should_recur: false, next_due: null, next_due_utc: null })],
    ['was changed while the model was thinking', async () => { await updateSpace(completed.id, { client: 'Contoso' }); return weekly; }],
    ['could not be judged', async () => { throw new Error('Offline'); }],
  ])('is left alone when it %s', async (_why, answer) => {
    vi.mocked(evaluateRecurrence).mockImplementation(answer);
    await handleRecurrence(completed);
    expect(await getSpace(completed.id)).toMatchObject({ status: 'done', due_at: '2026-01-15', completed_at: completed.completed_at });
    expect(events()).toEqual([]);
  });
});
