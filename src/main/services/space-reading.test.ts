import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const app = vi.hoisted(() => ({ workspace: '', online: true, sent: [] as unknown[][] }));
vi.mock('worker_threads', async original =>
  (await import('../fixtures/real-workers.mjs')).withRealWorkers(await original()));
vi.mock('electron', () => ({ net: { isOnline: () => app.online } }));
vi.mock('../ai', () => ({ parseSpaceWithAI: vi.fn(), evaluateRecurrence: vi.fn(), findSimilarSpace: vi.fn(async () => null) }));
vi.mock('../config', () => ({ getConfigValue: (key: string) => ({ workspace: app.workspace, sessions: {} })[key] }));
vi.mock('../notify', () => ({ notifyAllWindows: (...event: unknown[]) => { app.sent.push(event); } }));

import { evaluateRecurrence, parseSpaceWithAI } from '../ai';
import { removeFolder } from '../fixtures/real-workers.mjs';
import { closeDatabase, createSpace, deleteSpace, getSpace, initDatabase, prepareSpaceFolder, updateSpace } from '../storage';
import { drainGitOperations, getDbPath, getLogRoot, initWorkspace } from '../workspace';
import { dismissRecurrence } from './recurrence';
import { isWaitingForCopilot, readSpace, readWaitingSpaces, startReadingSpaces, stopReadingSpaces } from './space-reading';
import { completeSpace } from './space-status';

const due = { description: 'Call', client: 'Acme', due_at: 'tomorrow at 9', due_at_utc: '2026-01-02T09:00:00.000Z' };
const offline = new Error('Failed to get response from the AI model');
const waitingFile = () => path.join(app.workspace, '.whim', 'local', 'unread-spaces.json');
const write = async (body: string) => {
  const { id } = await createSpace({ body });
  await prepareSpaceFolder(app.workspace, id);
  return (await getSpace(id))!;
};

beforeEach(async () => {
  Object.assign(app, { workspace: fs.mkdtempSync(path.join(os.tmpdir(), 'whim-reading-')), online: true, sent: [] });
  initWorkspace(app.workspace);
  await initDatabase(getDbPath(app.workspace), getLogRoot(app.workspace));
  vi.mocked(parseSpaceWithAI).mockReset().mockResolvedValue(due);
  startReadingSpaces(app.workspace);
});
afterEach(async () => {
  stopReadingSpaces();
  vi.useRealTimers();
  await drainGitOperations();
  await closeDatabase();
  removeFolder(app.workspace);
});

it('sets what Copilot found, and leaves the title to the text', async () => {
  const { id } = await write('# Call Acme tomorrow at 9');
  await readSpace((await getSpace(id))!);
  expect(await getSpace(id)).toMatchObject({
    description: 'Call Acme tomorrow at 9', client: 'Acme', due_at: 'tomorrow at 9', due_at_utc: '2026-01-02T09:00:00.000Z',
  });
  expect(app.sent).toEqual([['space:processed', { spaceId: id }]]);
  expect(fs.existsSync(waitingFile())).toBe(false);
});

it('reads a space later, counting from when it was written, also after a restart', async () => {
  vi.mocked(parseSpaceWithAI).mockRejectedValue(offline);
  const { id } = await write('# Call Acme tomorrow at 9');
  await readSpace((await getSpace(id))!);
  expect(isWaitingForCopilot(id)).toBe(true);
  const [, writtenAt] = vi.mocked(parseSpaceWithAI).mock.lastCall!;

  stopReadingSpaces();
  vi.mocked(parseSpaceWithAI).mockResolvedValue(due);
  startReadingSpaces(app.workspace);
  await vi.waitFor(async () => expect(await getSpace(id)).toMatchObject({ due_at: 'tomorrow at 9' }));
  expect(vi.mocked(parseSpaceWithAI).mock.lastCall![1]).toEqual(writtenAt);
  await vi.waitFor(() => expect(fs.existsSync(waitingFile())).toBe(false));
  expect(isWaitingForCopilot(id)).toBe(false);
});

it('applies what it found unless the user set a date in the meantime', async () => {
  const [attached, dated] = [await write('# Call Acme'), await write('# Call Contoso')];
  vi.mocked(parseSpaceWithAI).mockImplementationOnce(async () => {
    await updateSpace(attached.id, { attachments: [{ filename: 'plan.pdf' }] as never });
    return due;
  }).mockImplementationOnce(async () => {
    await updateSpace(dated.id, { due_at: 'Friday' });
    return due;
  });
  await readSpace(attached);
  await readSpace(dated);
  expect([await getSpace(attached.id), await getSpace(dated.id)]).toMatchObject([{ due_at: 'tomorrow at 9' }, { due_at: 'Friday' }]);
});

it('keeps a date the user has set since, and forgets a deleted space', async () => {
  vi.mocked(parseSpaceWithAI).mockRejectedValue(offline);
  const [dated, deleted] = [await write('# Call Acme'), await write('# Call Contoso')];
  await readSpace(dated);
  await readSpace(deleted);
  await updateSpace(dated.id, { due_at: 'Friday' });
  await deleteSpace(deleted.id);
  vi.mocked(parseSpaceWithAI).mockResolvedValue(due);
  readWaitingSpaces();
  await vi.waitFor(() => expect(fs.existsSync(waitingFile())).toBe(false));
  expect(await getSpace(dated.id)).toMatchObject({ due_at: 'Friday', client: null });
});

it('brings a repeating space back once Copilot can say when', async () => {
  const space = await write('# Water the plants every Monday');
  const completed = (await completeSpace((await updateSpace(space.id, { due_at: 'Monday' }))!, {}))!;
  vi.mocked(evaluateRecurrence).mockRejectedValueOnce(offline);
  await readSpace(completed);
  expect(await getSpace(space.id)).toMatchObject({ status: 'done' });

  vi.mocked(evaluateRecurrence).mockResolvedValueOnce({ should_recur: true, reasoning: '', next_due: 'next Monday', next_due_utc: null });
  readWaitingSpaces();
  await vi.waitFor(async () => expect(await getSpace(space.id)).toMatchObject({ status: 'captured', due_at: 'next Monday' }));
  await dismissRecurrence(space.id);
});

it('keeps trying, less and less often, and reads all of them once one gets through', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.mocked(parseSpaceWithAI).mockRejectedValue(offline);
  const [first, second] = [await write('# First'), await write('# Second')];
  await readSpace(first);
  await readSpace(second);
  const asked = () => vi.mocked(parseSpaceWithAI).mock.calls.length;
  const after = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await new Promise(resolve => setImmediate(resolve)); };

  await after(29_000);
  expect(asked()).toBe(2);
  await after(2_000);
  await vi.waitFor(() => expect(asked()).toBe(3));
  await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
  await after(58_000);
  expect(asked()).toBe(3);
  await after(3_000);
  await vi.waitFor(() => expect(asked()).toBe(4));

  // Without a network there is nobody to ask.
  app.online = false;
  await after(600_000);
  expect(asked()).toBe(4);

  app.online = true;
  vi.mocked(parseSpaceWithAI).mockResolvedValue(due);
  await readSpace(await write('# Third'));
  await vi.waitFor(async () => {
    expect([await getSpace(first.id), await getSpace(second.id)]).toMatchObject([{ due_at: 'tomorrow at 9' }, { due_at: 'tomorrow at 9' }]);
  });
});
