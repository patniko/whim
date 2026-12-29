import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { compactOldSegments, repairLog } from './compaction';
import { emptyReplayResult, replayLog, type LogEvent } from './eventlog';
import { createPersistenceSchema } from './persistence-schema';
import { readLines, readSnapshotManifest, snapshotChunkFiles } from './persistence-snapshot';
import { listLogFiles, MAX_SEGMENT_BYTES } from './log-store';
import { computeFingerprint } from './db-fingerprint';

vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));

let directory: string;
let logRoot: string;
let db: Database.Database;
const old = '2024-01-01T00:00:00.000Z';
const now = new Date('2026-09-07T00:00:00.000Z');
const hot = '2026-08-30T00:00:00.000Z';

function event(op: string, data: Record<string, unknown>, ts = old): LogEvent {
  return { ts, op, data };
}

function seed(bucket: string, events: LogEvent[], number = 1): string {
  const file = path.join(logRoot, bucket, `events-${String(number).padStart(3, '0')}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, events.map(e => JSON.stringify(e) + '\n').join(''));
  return file;
}

function subagent(id = 'child', side?: string): LogEvent {
  return event('subagent.created', {
    id, parent_agent_id: 'parent', agent_name: 'explore', started_at: 1,
    streaming_content: side ? '' : 'expired inline', streaming_content_path: side,
    total_tokens: 456, total_tool_calls: 2, created_at: old, updated_at: old,
  });
}

function tool(id = 'tool', side?: string): LogEvent {
  return event('subagent_tool.created', {
    subagent_id: 'child', parent_agent_id: 'parent', tool_call_id: id,
    tool_name: 'read', result_path: side, created_at: old,
  });
}

function space(): LogEvent {
  return event('space.create', { id: 'space', description: 'Before', created_at: old, updated_at: old });
}

function compact() {
  return compactOldSegments(logRoot, { now });
}

/** Read the log from the start, as after losing the cache. */
function replay() {
  db.close();
  db = new Database(':memory:');
  createPersistenceSchema(db);
  return replayLog(logRoot, db);
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-compaction-recovery-'));
  logRoot = path.join(directory, 'events');
  db = new Database(':memory:');
  createPersistenceSchema(db);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('durable compaction recovery', () => {
  it('splits a large snapshot into parts, and changes nothing while one of them is missing', () => {
    const message = (seq: number) => event('agent_chat.appended', {
      agent_id: 'parent', seq, type: 'assistant.message', timestamp: old, payload: 'x'.repeat(1024 * 1024),
    });
    const firstSegment = seed('2024-01', [subagent(), tool(), ...Array.from({ length: 14 }, (_, i) => message(i + 1))]);
    seed('2024-01', Array.from({ length: 14 }, (_, i) => message(i + 15)), 2);
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (file === firstSegment) throw new Error('Injected interruption after sharded snapshot publication');
      return unlink(file);
    });
    expect(compact().reason).toBe('write-failed');
    vi.restoreAllMocks();
    expect(fs.existsSync(firstSegment)).toBe(true);
    const chunks = snapshotChunkFiles(logRoot);
    expect(chunks.length).toBeGreaterThan(1);
    const snapshot = path.join(logRoot, 'snapshot.jsonl');
    for (const file of [snapshot, ...chunks]) expect(fs.statSync(file).size).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    const fingerprint = computeFingerprint(logRoot, path.join(directory, 'cache.db'));
    expect(fingerprint.logFiles.map(file => file.path)).toEqual([...listLogFiles(logRoot), ...chunks]);
    const counts = () => ['agent_chat_events', 'subagent_tool_calls'].map(table => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    expect(replay()).toEqual(emptyReplayResult());
    expect(counts()).toEqual([28, 1]);
    expect(compact().ran).toBe(true);
    expect(fs.existsSync(firstSegment)).toBe(false);

    const [part, index] = [chunks[0]!, fs.readFileSync(snapshot)];
    fs.renameSync(part, `${part}.elsewhere`);
    const incomplete = replay();
    expect(incomplete).toEqual({ ...emptyReplayResult(), missing: [part] });
    expect(repairLog(logRoot, { ...incomplete, snapshotBroken: true })).toHaveLength(1);
    seed('2024-02', [space()]);
    expect(compact().reason).toBe('write-failed');
    expect(fs.readFileSync(snapshot)).toEqual(index);
    fs.renameSync(`${part}.elsewhere`, part);
    expect(replay()).toEqual(emptyReplayResult());
    expect(counts()).toEqual([28, 1]);

    // A readable but altered part is not passed off as intact.
    const fd = fs.openSync(chunks[1]!, 'r+');
    try { fs.writeSync(fd, 'X', fs.fstatSync(fd).size - 10); } finally { fs.closeSync(fd); }
    expect(replay()).toMatchObject({ lost: true, snapshotBroken: true });
  }, 30_000);

  it('writes one row per snapshot record without reading a whole log file into memory', () => {
    seed('2024-01', Array.from({ length: 100 }, (_, i) => [
      event('space.create', { ...space().data, id: `space-${i}`, body: 'x'.repeat(4096) }),
      event('agent_chat.appended', { agent_id: 'parent', seq: i + 1, type: 'assistant.message', timestamp: old, payload: 'x'.repeat(8192) }),
    ]).flat());
    const readFile = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].endsWith('.jsonl')) {
        throw new Error('Whole-log read forbidden in streaming regression');
      }
      return Reflect.apply(readFile, fs, args);
    });
    expect(compact().ran).toBe(true);
    const lines = [...readLines(path.join(logRoot, 'snapshot.jsonl'))];
    expect(lines).toHaveLength(202);
    expect(Math.max(...lines.map(line => line.text.length))).toBeLessThan(16 * 1024);
    replay();
    expect(db.prepare('SELECT COUNT(*) AS n FROM spaces').get()).toEqual({ n: 100 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_chat_events').get()).toEqual({ n: 100 });
  });

  it('round-trips cold and hot transcript and usage events, including a second compaction', () => {
    const payloads = [
      JSON.stringify({ content: 'Synthetic transcript' }),
      JSON.stringify({ inputTokens: 123, outputTokens: 45, cost: 0.125, model: 'synthetic' }),
    ];
    seed('2024-01', [
      event('agent_session.created', { id: 'parent', session_id: 'session', prompt: 'Synthetic', created_at: old, updated_at: old }),
      ...payloads.map((payload, i) => event('agent_chat.appended', {
        agent_id: 'parent', seq: i + 1, event_id: `event-${i}`, type: i ? 'assistant.usage' : 'assistant.message',
        timestamp: old, payload,
      })),
      subagent(), tool(),
    ]);
    const recent = seed('2026-08', [event('agent_chat.appended', {
      agent_id: 'parent', seq: 3, event_id: 'hot', type: 'user.message', timestamp: hot, payload: '{"content":"Hot"}',
    }, hot)]);
    expect(compact().ran).toBe(true);
    expect(fs.existsSync(recent)).toBe(true);
    replayLog(logRoot, db);
    expect(db.prepare('SELECT payload FROM agent_chat_events ORDER BY seq').all())
      .toEqual([...payloads, '{"content":"Hot"}'].map(payload => ({ payload })));
    expect(db.prepare('SELECT total_tokens, total_tool_calls FROM subagent_records').get())
      .toEqual({ total_tokens: 456, total_tool_calls: 2 });
    expect(compactOldSegments(logRoot, { now: new Date('2026-11-01') }).ran).toBe(true);
    db.close();
    db = new Database(':memory:');
    createPersistenceSchema(db);
    replayLog(logRoot, db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_chat_events').get()).toEqual({ n: 3 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM subagent_tool_calls').get()).toEqual({ n: 1 });
  });

  it('retains every source and publishes nothing on unsupported events or SQL failures', () => {
    const segment = seed('2024-01', [space(), event('future.durable_event', { important: true })]);
    const original = fs.readFileSync(segment);
    expect(compact()).toMatchObject({ ran: false, reason: 'write-failed' });
    expect(fs.readFileSync(segment)).toEqual(original);
    expect(fs.existsSync(path.join(logRoot, 'snapshot.jsonl'))).toBe(false);
    fs.writeFileSync(segment, JSON.stringify(event('agent_chat.appended', { seq: 1, payload: '{}' })) + '\n');
    expect(compact()).toMatchObject({ ran: false, reason: 'write-failed' });
    expect(fs.existsSync(segment)).toBe(true);
  });

  it('does not swallow a missing chat table during replay', () => {
    seed('2024-01', [event('agent_chat.appended', {
      agent_id: 'parent', seq: 1, type: 'assistant.usage', timestamp: old, payload: '{}',
    })]);
    db.exec('DROP TABLE agent_chat_events');
    expect(() => replayLog(logRoot, db)).toThrow('no such table: agent_chat_events');
  });

  it('leaves what only a newer version understands alone', () => {
    const newer = [
      event('snapshot', { future_entity: [{ id: 1 }] }),
      event('snapshot', { spaces: [{ ...space().data, future_durable_column: 'preserve me' }] }),
      event('snapshot.begin', { version: 2, covered: [], garbage: [], future_field: true }),
    ];
    for (const entry of newer) {
      const isBegin = entry.op === 'snapshot.begin';
      const file = isBegin ? path.join(logRoot, 'snapshot.jsonl') : seed('2024-01', [entry]);
      if (isBegin) fs.writeFileSync(file, JSON.stringify(entry) + '\n');
      const original = fs.readFileSync(file);
      expect(replay()).toMatchObject({ newerVersion: true, damaged: new Map() });
      expect(compact().reason).toBe('write-failed');
      expect(fs.readFileSync(file)).toEqual(original);
    }
  });

  it('compacts baseline-generated missing-row space updates without resurrecting their targets', () => {
    const history = fs.readFileSync(path.resolve('src/main/fixtures/legacy-space-noop.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line) as LogEvent);
    const segment = seed('2026-08', history);
    expect(compact().ran).toBe(true);
    expect(fs.existsSync(segment)).toBe(false);
    expect(replayLog(logRoot, db)).toEqual(emptyReplayResult());
    expect(db.prepare('SELECT id, description FROM spaces').all()).toEqual([
      { id: 'legacy-retained', description: 'Retained space' },
    ]);
  });

  it('replays session-id changes and durable transcript clears in order', () => {
    seed('2024-01', [
      event('agent_session.created', { id: 'parent', session_id: 'old', prompt: 'Synthetic', status: 'completed', created_at: old, updated_at: old }),
      event('agent_session.updated', { id: 'parent', session_id: 'new', updated_at: old }),
      event('agent_chat.appended', { agent_id: 'parent', seq: 1, type: 'assistant.message', timestamp: old, payload: 'old' }),
      event('agent_chat.cleared', { agent_id: 'parent' }),
      event('agent_chat.appended', { agent_id: 'parent', seq: 1, type: 'assistant.message', timestamp: old, payload: 'new' }),
    ]);
    expect(compact().ran).toBe(true);
    replayLog(logRoot, db);
    expect(db.prepare('SELECT session_id, status FROM agent_sessions').get()).toEqual({ session_id: 'new', status: 'completed' });
    expect(db.prepare('SELECT payload FROM agent_chat_events').all()).toEqual([{ payload: 'new' }]);
  });

  it('rejects torn cold segments instead of deleting the unapplied tail', () => {
    const segment = seed('2024-01', [space()]);
    fs.appendFileSync(segment, '{"ts":');
    expect(compact().reason).toBe('write-failed');
    expect(fs.readFileSync(segment, 'utf8')).toContain('{"ts":');
    replayLog(logRoot, db);
    expect(db.prepare('SELECT id FROM spaces').get()).toEqual({ id: 'space' });
  });

  it('survives interruption after publication and before any segment deletion without duplicate tools', () => {
    const segment = seed('2024-01', [subagent(), tool()]);
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (file === segment) throw new Error('Injected crash before unlink');
      return unlink(file);
    });
    expect(compact().reason).toBe('write-failed');
    vi.restoreAllMocks();
    expect(fs.existsSync(segment)).toBe(true);
    expect(readSnapshotManifest(logRoot).covered).toHaveLength(1);
    replayLog(logRoot, db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM subagent_tool_calls').get()).toEqual({ n: 1 });
    expect(compact().ran).toBe(true);
    expect(fs.existsSync(segment)).toBe(false);
  });

  it('survives partial deletion across multiple segments', () => {
    const first = seed('2024-01', [subagent(), tool('one')]);
    const second = seed('2024-02', [tool('two')]);
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (file === second) throw new Error('Injected crash after first unlink');
      return unlink(file);
    });
    expect(compact().reason).toBe('write-failed');
    vi.restoreAllMocks();
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(true);
    replayLog(logRoot, db);
    expect(db.prepare('SELECT tool_call_id FROM subagent_tool_calls ORDER BY id').all())
      .toEqual([{ tool_call_id: 'one' }, { tool_call_id: 'two' }]);
  });

  it('applies only what is news in a segment that came back after it was folded away', () => {
    const segment = seed('2024-01', [subagent(), tool('one')]);
    const original = fs.readFileSync(segment, 'utf8');
    const tools = () => (db.prepare('SELECT tool_call_id FROM subagent_tool_calls ORDER BY id').all() as { tool_call_id: string }[]).map(row => row.tool_call_id);
    expect(compact().ran).toBe(true);
    // Another computer added to it before it saw the snapshot.
    seed('2024-01', []);
    fs.writeFileSync(segment, original + JSON.stringify(tool('two')) + '\n');
    replay();
    expect(tools()).toEqual(['one', 'two']);
    expect(compact().ran).toBe(true);
    replay();
    expect(tools()).toEqual(['one', 'two']);
    // The computers had different entries in it from the start.
    seed('2024-01', []);
    fs.writeFileSync(segment, original.replace('one', 'three') + original);
    expect(replay()).toEqual(emptyReplayResult());
    expect(tools()).toEqual(['one', 'two', 'three']);
    expect(compact().ran).toBe(true);
    replay();
    expect(tools()).toEqual(['one', 'two', 'three']);
  });

  it('does not let an old segment that arrives late undo newer changes', () => {
    const change = (description: string, updated_at: string) => event('space.update', { id: 'space', fields: { description, updated_at } });
    seed('2024-01', [space()]);
    seed('2024-03', [change('Newest', '2024-03-02')]);
    expect(compact().ran).toBe(true);
    seed('2024-02', [change('Older', '2024-02-02'), event('space.create', { ...space().data, id: 'elsewhere' })]);
    const rows = () => { replay(); return db.prepare('SELECT id, description FROM spaces ORDER BY id').all(); };
    const expected = [{ id: 'elsewhere', description: 'Before' }, { id: 'space', description: 'Newest' }];
    expect(rows()).toEqual(expected);
    expect(compact().ran).toBe(true);
    expect(rows()).toEqual(expected);
  });

  it('retains the previous snapshot and source when rename fails', () => {
    seed('2024-01', [space()]);
    expect(compact().ran).toBe(true);
    const snapshot = path.join(logRoot, 'snapshot.jsonl');
    const original = fs.readFileSync(snapshot);
    const segment = seed('2024-02', [event('space.update', { id: 'space', fields: { description: 'After' } })]);
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('Injected publication failure'); });
    expect(compact().reason).toBe('write-failed');
    expect(fs.readFileSync(snapshot)).toEqual(original);
    expect(fs.existsSync(segment)).toBe(true);
    expect(fs.readdirSync(logRoot).filter(file => file.includes('.tmp-'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('retains sources when the snapshot directory cannot be synced after rename', () => {
    const segment = seed('2024-01', [subagent(), tool()]);
    const sync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (fs.fstatSync(fd).isDirectory()) throw new Error('Injected directory sync failure');
      sync(fd);
    });
    expect(compact().reason).toBe('write-failed');
    vi.restoreAllMocks();
    expect(fs.existsSync(segment)).toBe(true);
    replayLog(logRoot, db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM subagent_tool_calls').get()).toEqual({ n: 1 });
  });

  it.each([
    ['has a changed row', (text: string) => text.replace('Before', 'Altered')],
    ['lost its end', (text: string) => text.trim().split('\n').slice(0, -1).join('\n') + '\n'],
    ['has a row that is not readable', (text: string) => text.replace('"other"', '"other')],
  ])('reads what it can from a snapshot that %s, and writes a whole one', (_what, damage) => {
    seed('2024-01', [space(), event('space.create', { ...space().data, id: 'other' })]);
    expect(compact().ran).toBe(true);
    const snapshot = path.join(logRoot, 'snapshot.jsonl');
    const damaged = damage(fs.readFileSync(snapshot, 'utf8'));
    fs.writeFileSync(snapshot, damaged);
    const result = replay();
    expect(result).toMatchObject({ lost: true, snapshotBroken: true });
    const rows = db.prepare('SELECT * FROM spaces ORDER BY id').all();
    expect(rows.length).toBeGreaterThan(0);

    const [copy] = repairLog(logRoot, result);
    expect(fs.readFileSync(copy!, 'utf8')).toBe(damaged);
    expect(replay()).toEqual(emptyReplayResult());
    expect(db.prepare('SELECT * FROM spaces ORDER BY id').all()).toEqual(rows);
  });

  it('combines the snapshots of two computers that folded their logs away separately', () => {
    const snapshot = path.join(logRoot, 'snapshot.jsonl');
    const compacted = (events: LogEvent[]) => {
      fs.rmSync(snapshot, { force: true });
      seed('2024-01', [space(), subagent(), tool(), ...events]);
      expect(compact().ran).toBe(true);
      return fs.readFileSync(snapshot, 'utf8');
    };
    const change = (fields: object) => event('space.update', { id: 'space', fields });
    const here = compacted([change({ description: 'Newer', updated_at: '2024-01-03' }), tool('here')]);
    const there = compacted([change({ description: 'Older', updated_at: '2024-01-02' }), event('space.create', { ...space().data, id: 'there' })]);
    fs.writeFileSync(snapshot, here + there);
    const result = replay();
    expect(result).toEqual({ ...emptyReplayResult(), snapshotBroken: true });
    repairLog(logRoot, result);
    expect(replay()).toEqual(emptyReplayResult());
    expect(db.prepare('SELECT id, description FROM spaces ORDER BY id').all())
      .toEqual([{ id: 'space', description: 'Newer' }, { id: 'there', description: 'Before' }]);
    expect(db.prepare('SELECT tool_call_id FROM subagent_tool_calls ORDER BY id').all()).toEqual([{ tool_call_id: 'tool' }, { tool_call_id: 'here' }]);
  });

  it('does not reorder a cold segment after a retained hot segment', () => {
    seed('2024-01', [space()]);
    const first = seed('2024-02', [event('space.update', { id: 'space', fields: { description: 'Hot' } }, hot)]);
    const second = seed('2024-03', [event('space.update', { id: 'space', fields: { description: 'Last' } })]);
    expect(compact().compactedSegments).toBe(1);
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(true);
    replayLog(logRoot, db);
    expect(db.prepare('SELECT description FROM spaces').get()).toEqual({ description: 'Last' });
  });

  it('uses every event timestamp rather than the final timestamp to determine age', () => {
    const file = seed('2024-01', [space(), event('space.update', { id: 'space', fields: { description: 'Hot' } }, hot), space()]);
    expect(compact().reason).toBe('nothing-to-compact');
    expect(fs.existsSync(file)).toBe(true);
  });

  it('protects hot references and hot subagent updates while retaining the existing cold-content expiry', () => {
    const contentDir = path.join(directory, 'subagent-content');
    fs.mkdirSync(contentDir);
    for (const name of ['shared.txt', 'cold.txt', 'active.txt']) fs.writeFileSync(path.join(contentDir, name), 'synthetic');
    seed('2024-01', [
      subagent('child', 'shared.txt'), subagent('expired', 'cold.txt'), subagent('active', 'active.txt'),
    ]);
    seed('2026-08', [
      event('subagent.created', { ...subagent('hot-child', 'shared.txt').data }, hot),
      event('subagent.updated', { id: 'active', status: 'completed', updated_at: hot }, hot),
    ]);
    expect(compact().removedSideFiles).toBe(1);
    expect(fs.existsSync(path.join(contentDir, 'shared.txt'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'active.txt'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'cold.txt'))).toBe(false);
    replayLog(logRoot, db);
    expect(db.prepare('SELECT streaming_content_path FROM subagent_records WHERE id = ?').get('active'))
      .toEqual({ streaming_content_path: 'active.txt' });
  });

  it('resumes side-file GC after interruption without deleting retained content', () => {
    const contentDir = path.join(directory, 'subagent-content');
    fs.mkdirSync(contentDir);
    const side = path.join(contentDir, 'cold.txt');
    fs.writeFileSync(side, 'synthetic');
    seed('2024-01', [subagent('child', 'cold.txt')]);
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (file === side) throw new Error('Injected GC interruption');
      return unlink(file);
    });
    expect(compact().reason).toBe('write-failed');
    vi.restoreAllMocks();
    expect(fs.existsSync(side)).toBe(true);
    expect(compact().removedSideFiles).toBe(1);
    expect(fs.existsSync(side)).toBe(false);
  });

  it('expires superseded cold side-file versions without sweeping unrelated files', () => {
    const contentDir = path.join(directory, 'subagent-content');
    fs.mkdirSync(contentDir);
    for (const name of ['previous.txt', 'current.txt', 'unrelated.txt']) {
      fs.writeFileSync(path.join(contentDir, name), 'synthetic');
    }
    seed('2024-01', [
      subagent('child', 'previous.txt'),
      event('subagent.updated', { id: 'child', streaming_content_path: 'current.txt', updated_at: old }),
    ]);
    expect(compact().removedSideFiles).toBe(2);
    expect(fs.readdirSync(contentDir)).toEqual(['unrelated.txt']);
  });

  it('preserves legacy intent snapshots', () => {
    fs.mkdirSync(logRoot);
    fs.writeFileSync(path.join(logRoot, 'snapshot.jsonl'), JSON.stringify(event('snapshot', {
      intents: [{ ...space().data, status: 'captured' }],
    })) + '\n');
    seed('2024-02', [event('intent.update', { id: 'space', fields: { description: 'Legacy updated' } })]);
    expect(compact().ran).toBe(true);
    replayLog(logRoot, db);
    expect(db.prepare('SELECT description FROM spaces').get()).toEqual({ description: 'Legacy updated' });
  });
});
