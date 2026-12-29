import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('worker_threads', async original =>
  (await import('./fixtures/real-workers.mjs')).withRealWorkers(await original()));
vi.mock('./notify', () => ({ notifyAllWindows: vi.fn() }));

import {
  initWorkspace, initDatabase, closeDatabase, createSpace, getSpace, listSpaces, updateSpace,
  getStorageReadiness, withWorkspaceContext, applyIncomingChanges,
  writeDocument, syncCanvasContent, compactOldSegments,
  listSpaceSummaries, moveSpaceFolder,
  withStorageBarrier, createSubagentRecord, createSubagentToolCall, listSubagentToolCalls,
  createAgentSession, updateCanvasAgentStatus, updateAgentSessionStatus, getAgentSession,
  createSkillDocument, deleteSkillDirectory, describeSkills, readDocument,
  openRuntimeHistory, appendRuntimeHistory, queryRuntimeHistory, listAgentChatEvents,
  saveSkillSchedule,
  indexSkills, listSkills,
  publishArtifact, acknowledgeArtifactPublication,
} from './storage';
import { appendEvent } from './eventlog';
import { notifyAllWindows } from './notify';
import { removeFolder, startedWorkers } from './fixtures/real-workers.mjs';

let workspace: string;
beforeEach(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-storage-test-'));
  await initWorkspace(workspace);
  await initDatabase(path.join(workspace, '.whim', 'spaces.db'), path.join(workspace, '.whim', 'events'));
});
afterEach(async () => {
  await closeDatabase();
  removeFolder(workspace);
});

describe('sole persistence worker', () => {
  it('durably acknowledges artifact publications through the worker boundary', async () => {
    const space = await createSpace({ body: '# Artifact fixture' });
    const folder = path.join(workspace, space.folder!);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'report.html'), '<h1>Fixture</h1>');
    const input = {
      workspaceRoot: workspace, folder: space.folder!, spaceId: space.id,
      artifactId: 'fixture', title: 'Fixture', sourceRelativePath: 'report.html',
    };
    const published = await publishArtifact(input);
    const publicationId = published.artifact.pendingPublicationId;
    expect(publicationId).toBeTypeOf('string');
    if (!publicationId) throw new Error('Missing publication receipt');
    const receipt = { ...input, publicationId };
    expect(await acknowledgeArtifactPublication({ ...receipt, publicationId: 'stale' })).toBe(false);
    expect(await acknowledgeArtifactPublication(receipt)).toBe(true);
    expect(await acknowledgeArtifactPublication(receipt)).toBe(false);
    const retry = await publishArtifact(input);
    expect(retry.changed).toBe(false);
    expect(retry.artifact.pendingPublicationId).toBeUndefined();
  });

  it('starts without Electron and forwards schedule notifications to the main process', async () => {
    vi.mocked(notifyAllWindows).mockClear();
    const schedule = await saveSkillSchedule(workspace, 'fixture-skill', 'daily', '09:00', null, {
      timeZone: 'UTC', intent: '', readOnlyServers: [],
    });
    expect(schedule.skillId).toBe('fixture-skill');
    expect(notifyAllWindows).toHaveBeenCalledExactlyOnceWith('skills:changed');
  });

  it('normalizes runtime history off-main without writing ephemeral transcripts to the durable mirror', async () => {
    expect(await openRuntimeHistory('ephemeral', 'session', true)).toBeUndefined();
    await appendRuntimeHistory('ephemeral', 'session', [{
      id: 'event', type: 'assistant.message', timestamp: '2026-09-07',
      payload: JSON.stringify({ messageId: 'answer', content: 'Synthetic ephemeral content' }),
    }], 'next');
    const page = await queryRuntimeHistory('ephemeral', 'session', { limit: 1 });
    expect(page.items).toMatchObject([{ id: 'assistant:answer', content: 'Synthetic ephemeral content' }]);
    expect(page.watermark).toBe(0);
    expect(await listAgentChatEvents('ephemeral')).toEqual([]);
    await closeDatabase();
    await initDatabase(path.join(workspace, '.whim', 'spaces.db'), path.join(workspace, '.whim', 'events'));
    expect(await openRuntimeHistory('ephemeral', 'session', true)).toBeUndefined();
    expect((await queryRuntimeHistory('ephemeral', 'session')).items).toEqual([]);
  });
  it('durably creates and edits skill documents and reads report metadata off-main', async () => {
    const filePath = await createSkillDocument(workspace, 'fixture-skill', '---\nname: Fixture\ncanvas: true\nspace_mode: reuse\n---\nOriginal\n');
    const content = await readDocument(filePath, workspace);
    const skill = {
      id: 'fixture-skill', name: 'Fixture', description: '', emoji: '', folder: '.agents/skills/fixture-skill', filePath,
      schedule: null, schedule_time: null, schedule_day: null, next_run_at: null, last_run_at: null,
      created_at: '', updated_at: '',
    };
    expect(await describeSkills(workspace, [skill])).toEqual([{ canvas: true }]);
    await writeDocument({ filePath, root: workspace, expected: content, content: `${content}Saved\n` });
    await expect(writeDocument({ filePath, root: workspace, expected: content, content: 'stale' })).rejects.toThrow('merge_stale');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(`${content}Saved\n`);
    await expect(deleteSkillDirectory(workspace, '.agents/skills')).rejects.toThrow('Invalid skill');
    await deleteSkillDirectory(workspace, skill.folder);
    expect(fs.existsSync(filePath)).toBe(false);
  });
  it('defers producer writes across synchronization and acknowledges them only after release', async () => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const synchronization = withStorageBarrier(async () => { entered(); await wait; });
    await ready;
    let acknowledged = false;
    const saving = createSpace({ body: 'during synchronization' }).then(space => { acknowledged = true; return space; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(acknowledged).toBe(false);
    release();
    await synchronization;
    const space = await saving;
    expect((await getSpace(space.id))?.body).toBe(space.body);
  });

  it('does not reapply acknowledged non-idempotent local events before or after remote appends', async () => {
    await createSubagentRecord({
      id: 'sub', parent_agent_id: 'parent', tool_call_id: 'call', agent_name: 'synthetic',
      display_name: 'Fixture', description: '', agent_type: 'task', status: 'completed',
      started_at: 1, completed_at: 2, duration_ms: 1, model: null, total_tokens: null,
      total_tool_calls: 1, error: null, streaming_content: '', turns_json: '[]', progress_json: '{}',
    });
    await createSubagentToolCall({
      subagent_id: 'sub', parent_agent_id: 'parent', tool_call_id: 'tool', tool_name: 'fixture', arguments_json: '{}',
      success: 1, error: null, started_at: 1, completed_at: 2, result: 'done',
    });
    await withStorageBarrier(async () => {});
    expect(await listSubagentToolCalls('sub')).toHaveLength(1);
    const space = await createSpace({ body: 'local suffix' });
    appendEvent(path.join(workspace, '.whim', 'events'), 'space.update', {
      id: space.id, fields: { description: 'remote suffix' },
    });
    await applyIncomingChanges();
    expect(await listSubagentToolCalls('sub')).toHaveLength(1);
    expect((await getSpace(space.id))?.description).toBe('remote suffix');
  });

  it('restores disk projections before acknowledging a compaction storage barrier', async () => {
    const space = await createSpace({ body: '# Original logged title' });
    const deleted = await createSpace({ body: '# Deleted remotely' });
    const missingCanvas = await createSpace({ body: '# Missing canvas title' });
    for (const [item, content] of [
      [space, '# Disk title\ncanvasexclusive'],
      [deleted, '# Deleted disk title\ndeletedexclusive'],
      [missingCanvas, '# Removed disk title\nremovedexclusive'],
    ] as const) {
      const folder = path.join(workspace, item.folder!);
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'canvas.md'), content);
    }
    await createSkillDocument(workspace, 'fixture', '---\nname: Fixture\n---\n');
    await createSkillDocument(workspace, 'removed', '---\nname: Removed\n---\n');
    await syncCanvasContent(workspace);
    await indexSkills(workspace);
    expect((await getSpace(space.id))?.description).toBe('Disk title');
    expect((await listSpaceSummaries({ query: 'canvasexclusive' })).total).toBe(1);
    expect((await listSkills()).map(skill => skill.id).sort()).toEqual(['fixture', 'removed']);

    const root = path.join(workspace, '.whim', 'events');
    appendEvent(root, 'space.delete', { id: deleted.id });
    fs.unlinkSync(path.join(workspace, missingCanvas.folder!, 'canvas.md'));
    await deleteSkillDirectory(workspace, '.agents/skills/removed');
    const compaction = await compactOldSegments(root, { now: new Date(Date.now() + 90 * 86400_000) });
    expect(compaction.ran).toBe(true);

    await withStorageBarrier(async () => {
      expect(await getSpace(space.id)).toMatchObject({ description: 'Disk title' });
      expect((await listSpaceSummaries({ query: 'canvasexclusive' })).total).toBe(1);
      expect(await getSpace(deleted.id)).toBeNull();
      expect((await listSpaceSummaries({ query: 'deletedexclusive' })).total).toBe(0);
      expect((await listSpaceSummaries({ query: 'removedexclusive' })).total).toBe(0);
      expect((await getSpace(missingCanvas.id))?.description).toBe('Missing canvas title');
      expect((await listSkills()).map(skill => skill.id)).toEqual(['fixture']);
    });
    await closeDatabase();
    await initDatabase(path.join(workspace, '.whim', 'spaces.db'), root);
    expect(await getSpace(space.id)).toMatchObject({ description: 'Disk title' });
    expect((await listSpaceSummaries({ query: 'canvasexclusive' })).total).toBe(1);
    expect((await listSkills()).map(skill => skill.id)).toEqual(['fixture']);
  });

  it('takes in changes although one canvas can not be read', async () => {
    const [locked, other] = [await createSpace({ body: '# Locked' }), await createSpace({ body: '# Other' })];
    const canvasOf = (space: { folder: string | null }) => path.join(workspace, space.folder!, 'canvas.md');
    fs.mkdirSync(canvasOf(locked), { recursive: true });
    fs.mkdirSync(path.dirname(canvasOf(other)));
    fs.writeFileSync(canvasOf(other), '# Other title\nindexedexclusive');
    // Compacting replaces what the cache was built from, so it is built again.
    expect((await compactOldSegments(path.join(workspace, '.whim', 'events'), {
      now: new Date(Date.now() + 90 * 86400_000),
    })).ran).toBe(true);
    await applyIncomingChanges();
    expect(await getSpace(locked.id)).toMatchObject({ description: 'Locked' });
    expect(await getSpace(other.id)).toMatchObject({ description: 'Other title' });
    expect((await listSpaceSummaries({ query: 'indexedexclusive' })).total).toBe(1);

    fs.rmdirSync(canvasOf(locked));
    fs.writeFileSync(canvasOf(locked), '# Readable again');
    await syncCanvasContent(workspace);
    expect(await getSpace(locked.id)).toMatchObject({ description: 'Readable again' });
  });

  it('preserves historical session-only canvas no-ops without relaxing unrelated update targets', async () => {
    const now = new Date().toISOString();
    await createAgentSession({
      id: 'quick', session_id: 'session', space_id: null, prompt: 'Fixture', status: 'running',
      summary: '', working_dir: workspace, source: 'sdk', persona_handle: null,
      quoted_text: null, run_location: 'local', created_at: now, updated_at: now,
    });
    await updateCanvasAgentStatus('quick', 'completed');
    await updateAgentSessionStatus('quick', 'completed', 'Done');
    appendEvent(path.join(workspace, '.whim', 'events'), 'canvas_agent.updated', {
      id: 'quick', status: 'completed', updated_at: now,
    });
    await applyIncomingChanges();
    expect((await getAgentSession('quick'))?.status).toBe('completed');
    await expect(updateCanvasAgentStatus('missing', 'failed')).rejects.toThrow('missing');
  });

  it('reconciles unopened and archived canvases after external file edits', async () => {
    const space = await createSpace({ body: 'Synthetic title' });
    const folder = path.join(workspace, space.folder!);
    fs.mkdirSync(folder, { recursive: true });
    const canvas = path.join(folder, 'canvas.md');
    fs.writeFileSync(canvas, '# Title\noriginal search token');
    const indexing = syncCanvasContent(workspace);
    expect(getStorageReadiness().indexing).toBe(true);
    await indexing;
    expect(getStorageReadiness().indexing).toBe(false);
    expect((await listSpaceSummaries({ query: 'original search' })).total).toBe(1);
    fs.writeFileSync(canvas, '# Title\nexternal search token');
    await vi.waitFor(async () => expect((await listSpaceSummaries({ query: 'external search' })).total).toBe(1), { timeout: 5000 });
    expect((await listSpaceSummaries({ query: 'original search' })).total).toBe(0);
    await moveSpaceFolder(workspace, space.folder!, true);
    const archived = path.join(workspace, '.whim', 'archive', space.folder!, 'canvas.md');
    fs.writeFileSync(archived, '# Title\narchived search token');
    await vi.waitFor(async () => expect((await listSpaceSummaries({ query: 'archived search' })).total).toBe(1), { timeout: 5000 });
    fs.unlinkSync(archived);
    await vi.waitFor(async () => expect((await listSpaceSummaries({ query: 'archived search' })).total).toBe(0), { timeout: 5000 });
  });

  it('orders reads after durable writes and replays the acknowledged result', async () => {
    const created = await createSpace({ body: 'synthetic capture' });
    const write = updateSpace(created.id, { description: 'saved' });
    const read = getSpace(created.id);
    expect((await read)?.description).toBe('saved');
    await write;
    await closeDatabase();
    await initDatabase(path.join(workspace, '.whim', 'spaces.db'), path.join(workspace, '.whim', 'events'));
    expect((await getSpace(created.id))?.description).toBe('saved');
  });

  it('refuses what it has no room for, but keeps what it accepted and what Git brought in', async () => {
    let release!: () => void;
    // Nothing leaves the queue until the barrier ends, however fast the machine is.
    const synchronization = withStorageBarrier(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      const now = new Date().toISOString();
      appendEvent(path.join(workspace, '.whim', 'events'), 'space.create', { id: 'pulled', description: 'Pulled', created_at: now, updated_at: now });
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    const accepted = createSpace({ body: 'Accepted' });
    const reads = Promise.allSettled(Array.from({ length: 300 }, () => getSpace('missing')));
    await expect(createSpace({ body: 'Refused' })).rejects.toThrow('capacity');
    release();
    await Promise.all([synchronization, reads]);
    const { id } = await accepted;
    expect((await listSpaces()).map(space => space.id).sort()).toEqual([id, 'pulled'].sort());
  });

  it('drains admitted work on close and rejects later writes', async () => {
    const saved = createSpace({ body: 'before close' });
    const closing = closeDatabase();
    await expect(createSpace({ body: 'after close' })).rejects.toThrow('closing');
    await saved;
    await closing;
    expect(getStorageReadiness().state).toBe('closed');
  });

  it('coalesces overlapping closes and settles every waiter after draining the real worker', async () => {
    const saved = createSpace({ body: 'before overlapping close' });
    const first = closeDatabase();
    const second = closeDatabase();
    expect(second).toBe(first);
    const space = await saved;
    await Promise.all([first, second]);
    expect(getStorageReadiness()).toMatchObject({ state: 'closed', pending: 0 });
    await initDatabase(path.join(workspace, '.whim', 'spaces.db'), path.join(workspace, '.whim', 'events'));
    expect(await getSpace(space.id)).toMatchObject({ body: space.body });
  });

  it('coalesces closes waiting on a barrier without orphaning deferred requests', async () => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const synchronization = withStorageBarrier(async () => { entered(); await wait; });
    await ready;
    const saved = createSpace({ body: 'admitted before barrier close' });
    const first = closeDatabase();
    const second = closeDatabase();
    expect(second).toBe(first);
    release();
    await Promise.all([synchronization, saved, first, second]);
    expect(getStorageReadiness()).toMatchObject({ state: 'closed', pending: 0 });
  });

  it('settles overlapping closes after a worker failure and allows reopening', async () => {
    const saved = await createSpace({ body: 'saved before worker failure' });
    await startedWorkers.at(-1).terminate();
    const first = closeDatabase();
    const second = closeDatabase();
    expect(second).toBe(first);
    const results = await Promise.allSettled([first, second]);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(String(result.reason)).toContain('Storage worker exited');
    }
    expect(getStorageReadiness()).toMatchObject({ state: 'closed', pending: 0 });
    await closeDatabase();
    await initDatabase(path.join(workspace, '.whim', 'spaces.db'), path.join(workspace, '.whim', 'events'));
    expect((await getSpace(saved.id))?.body).toBe(saved.body);
  });

  it('rejects continuations retained from an earlier workspace generation', async () => {
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    const stale = withWorkspaceContext(async () => {
      await wait;
      return createSpace({ body: 'must not cross workspace' });
    });
    await closeDatabase();
    await initDatabase(path.join(workspace, '.whim', 'spaces.db'), path.join(workspace, '.whim', 'events'));
    resume();
    await expect(stale).rejects.toThrow('Stale workspace');
  });

  it('rejects stale skill indexing from A without inserting old skills or deleting B skills', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-storage-other-'));
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    try {
      await createSkillDocument(workspace, 'old-only', '---\nname: Old workspace\n---\n');
      const stale = withWorkspaceContext(async () => {
        await wait;
        return Promise.allSettled([
          createSpace({ body: 'old continuation' }),
          indexSkills(workspace),
        ]);
      });
      await closeDatabase();
      await initWorkspace(other);
      await initDatabase(path.join(other, '.whim', 'spaces.db'), path.join(other, '.whim', 'events'));
      await createSkillDocument(other, 'new-only', '---\nname: New workspace\n---\n');
      await indexSkills(other);
      resume();
      const results = await stale;
      for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') expect(String(result.reason)).toContain('Stale workspace');
      }
      expect((await listSkills()).map(skill => skill.id)).toEqual(['new-only']);
    } finally {
      resume();
      await closeDatabase();
      removeFolder(other);
    }
  });

  it('revalidates skill indexing when the workspace changes between batches', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-storage-batch-other-'));
    try {
      for (let i = 0; i < 20; i++) {
        const folder = path.join(workspace, '.agents', 'skills', `old-${i}`);
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: Old ${i}\n---\n`);
      }
      const indexing = indexSkills(workspace);
      const result = Promise.allSettled([indexing]);
      await initWorkspace(other);
      await initDatabase(path.join(other, '.whim', 'spaces.db'), path.join(other, '.whim', 'events'));
      expect((await result)[0].status).toBe('rejected');
      await createSkillDocument(other, 'new-only', '---\nname: New workspace\n---\n');
      await indexSkills(other);
      expect((await listSkills()).map(skill => skill.id)).toEqual(['new-only']);
    } finally {
      await closeDatabase();
      removeFolder(other);
    }
  });

  it('durably compares document revisions in the worker and preserves conflicts', async () => {
    const filePath = path.join(workspace, 'document.md');
    await writeDocument({ filePath, root: workspace, expected: undefined, content: 'base' });
    await writeDocument({ filePath, root: workspace, expected: 'base', content: 'remote' });
    await expect(writeDocument({ filePath, root: workspace, expected: 'base', content: 'local' })).rejects.toThrow('merge_stale');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('remote');
  });

  it('saves without taking up the main thread', async () => {
    const filePath = path.join(workspace, 'capture.md');
    const content = `# Fixture\n${'x'.repeat(100_000)}`;
    const saving = writeDocument({ filePath, root: workspace, expected: undefined, content });
    // This thread does nothing else from here on, so only another one can write the file.
    const never = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(filePath) && Date.now() < deadline) Atomics.wait(never, 0, 0, 5);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(content);
    await saving;
  }, 40_000);
});
