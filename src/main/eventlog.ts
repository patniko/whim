import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import Database from 'better-sqlite3';
import { resolveActiveSegment, listLogFiles, SNAPSHOT_FILENAME } from './log-store';
import { MaintenanceInterrupted } from './maintenance-interrupt';
import { isSpaceFolderName, SNAPSHOT_COLUMNS, SNAPSHOT_OPERATIONS, type SnapshotTable } from './persistence-schema';
import {
  coveredOffset, parseManifest, parseSnapshotChunk, readLines, readSnapshotManifest, removeRanges, resolveSnapshotChunk, syncDirectory, writeAll,
  type ByteRange, type CoveredSegment, type LogLine,
} from './persistence-snapshot';

export interface LogEvent {
  ts: string;
  op: string;
  data: Record<string, any>;
}

export interface AppendReceipt {
  path: string;
  before: { size: number; mtimeMs: number } | null;
  after: { size: number; mtimeMs: number };
  bytesWritten: number;
}

const statementCaches = new WeakMap<Database.Database, Map<string, Database.Statement>>();

function prepare(db: Database.Database, sql: string): Database.Statement {
  let cache = statementCaches.get(db);
  if (!cache) {
    cache = new Map();
    statementCaches.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    if (cache.size >= 256) cache.clear();
    cache.set(sql, statement);
  }
  return statement;
}

const ALLOWED_SPACE_FIELDS = new Set([
  'description', 'body', 'raw_text', 'client', 'due_at', 'due_at_utc',
  'recurrence', 'completed_at', 'folder', 'status', 'created_at', 'updated_at',
  'attachments', 'source_skill_id',
]);

const EVENT_FIELDS: Record<string, readonly string[]> = {
  'space.create': [...SNAPSHOT_COLUMNS.spaces.split(', '), 'session_id', 'canvas_content'],
  'space.update': ['id', 'fields'],
  'space.assign_folder': ['id', 'folder', 'updated_at'],
  'space.delete': ['id'],
  'intent_event.log': [...SNAPSHOT_COLUMNS.space_events.split(', '), 'intent_id'],
  'canvas_agent.created': SNAPSHOT_COLUMNS.canvas_agents.split(', '),
  'canvas_agent.updated': ['id', 'status', 'pid', 'pid_provided', 'updated_at'],
  'agent_session.created': SNAPSHOT_COLUMNS.agent_sessions.split(', '),
  'agent_session.updated': ['id', 'status', 'summary', 'session_id', 'run_location', 'model', 'updated_at'],
  'agent_session.cca_result': ['id', 'cca_result_json', 'updated_at'],
  'agent_session.yolo': ['id', 'yolo_mode', 'updated_at'],
  'agent_session.deleted': ['id'],
  'agent_chat.appended': [...SNAPSHOT_COLUMNS.agent_chat_events.split(', '), 'id'],
  'agent_chat.cleared': ['agent_id'],
  'subagent.created': [...SNAPSHOT_COLUMNS.subagent_records.split(', '), 'streaming_content_digest', 'turns_digest'],
  'subagent.updated': ['id', 'status', 'completed_at', 'duration_ms', 'model', 'total_tokens', 'total_tool_calls', 'error',
    'streaming_content', 'streaming_content_path', 'streaming_content_digest', 'turns_json', 'turns_path', 'turns_digest', 'progress_json', 'updated_at'],
  'subagent_tool.created': [...SNAPSHOT_COLUMNS.subagent_tool_calls.split(', '), 'id', 'result_digest'],
  'subagent_tool.updated': ['subagent_id', 'tool_call_id', 'success', 'error', 'completed_at', 'result', 'result_path', 'result_digest'],
};

/** Well formed, but this version of whim doesn't know what it means. A newer one does. */
class UnsupportedEvent extends Error {}

export function parseEvent(text: string): LogEvent {
  const event = JSON.parse(text) as LogEvent;
  if (!event || typeof event.op !== 'string' || !event.data || typeof event.data !== 'object' || Array.isArray(event.data)) {
    throw new Error('Invalid durable event');
  }
  return event;
}

/** Whether this version understands all of an event. Compaction refuses to fold one it doesn't. */
export function validateDurableEvent(event: LogEvent): void {
  const op = event.op.replace(/^intent\./, 'space.');
  if (op === 'snapshot') {
    for (const [key, rows] of Object.entries(event.data)) {
      const table = key === 'intents' ? 'spaces' : key === 'intent_events' ? 'space_events' : key;
      if (!Object.prototype.hasOwnProperty.call(SNAPSHOT_COLUMNS, table)) throw new UnsupportedEvent(`Unsupported snapshot entity: ${key}`);
      if (!Array.isArray(rows)) throw new Error(`Invalid snapshot entity: ${key}`);
      const columns = SNAPSHOT_COLUMNS[table as keyof typeof SNAPSHOT_COLUMNS].split(', ');
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`Invalid snapshot row: ${key}`);
        for (const field of Object.keys(row)) {
          // Older snapshots may include local-only columns and SQLite row IDs.
          if (!columns.includes(field) && field !== 'id' &&
              !(table === 'spaces' && ['session_id', 'canvas_content'].includes(field)) &&
              !(table === 'space_events' && field === 'intent_id')) {
            throw new UnsupportedEvent(`Unsupported snapshot field: ${key}.${field}`);
          }
        }
      }
    }
    return;
  }
  const allowed = EVENT_FIELDS[op];
  if (!allowed) throw new UnsupportedEvent(`Unsupported durable event op: ${event.op}`);
  for (const field of Object.keys(event.data)) {
    if (!allowed.includes(field) && field !== 'intent_id') {
      throw new UnsupportedEvent(`Unsupported durable event field: ${op}.${field}`);
    }
  }
  if (op === 'space.update') {
    if (!event.data.fields || typeof event.data.fields !== 'object' || Array.isArray(event.data.fields)) {
      throw new Error('Invalid space update fields');
    }
    for (const field of Object.keys(event.data.fields)) {
      if (!ALLOWED_SPACE_FIELDS.has(field)) throw new UnsupportedEvent(`Unsupported space update field: ${field}`);
    }
  }
}

/**
 * Append a single event to the active rotated segment under `logRoot`.
 *
 * The active segment is resolved per-call so callers don't need to know
 * about month buckets or 25 MB rotation — they just pass the workspace
 * log root and the LogStore picks the right file.
 */
export function appendEvent(logRoot: string, op: string, data: Record<string, any>): AppendReceipt {
  const event: LogEvent = {
    ts: new Date().toISOString(),
    op,
    data,
  };
  const line = JSON.stringify(event) + '\n';
  const rootExisted = fs.existsSync(logRoot);
  const target = resolveActiveSegment(logRoot);
  const fileExisted = fs.existsSync(target);
  // A sync can leave a file without its final newline; joining two events there would damage both.
  if (fileExisted) recoverLogTail(target);
  const before = fileExisted ? fs.statSync(target) : null;
  const fd = fs.openSync(target, 'a');
  try {
    writeAll(fd, line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!fileExisted) {
    syncDirectory(path.dirname(target));
    syncDirectory(logRoot);
    if (!rootExisted) syncDirectory(path.dirname(logRoot));
  }
  const after = fs.statSync(target);
  return {
    path: target,
    before: before ? { size: before.size, mtimeMs: before.mtimeMs } : null,
    after: { size: after.size, mtimeMs: after.mtimeMs },
    bytesWritten: Buffer.byteLength(line),
  };
}

/** Make every segment safe to append to before opening storage, preserving damaged bytes. */
export function prepareSegments(logRoot: string): void {
  for (const file of listLogFiles(logRoot)) {
    if (path.basename(file) === SNAPSHOT_FILENAME) continue;
    restoreLineEndings(file);
    recoverLogTail(file);
  }
}

/**
 * Git for Windows can convert line endings on checkout. Committed like that,
 * every entry would look changed to other computers and be merged twice.
 */
function restoreLineEndings(file: string): void {
  let isConverted = false;
  for (const { text, from, to, terminated } of readLines(file)) {
    isConverted = terminated && to - from === Buffer.byteLength(text) + 2;
    break;
  }
  if (!isConverted) return;
  const input = fs.readFileSync(file);
  const returns: ByteRange[] = [];
  for (let at = input.indexOf('\r\n'); at !== -1; at = input.indexOf('\r\n', at + 2)) returns.push({ from: at, to: at + 1 });
  removeRanges(file, returns);
}

function recoverLogTail(file: string): void {
  const fd = fs.openSync(file, 'r+');
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return;
    const block = Buffer.allocUnsafe(64 * 1024);
    fs.readSync(fd, block, 0, 1, size - 1);
    if (block[0] === 10) return;
    let end = size;
    let boundary = 0;
    while (end > 0) {
      const start = Math.max(0, end - block.length);
      const count = fs.readSync(fd, block, 0, end - start, start);
      const newline = block.subarray(0, count).lastIndexOf(10);
      if (newline >= 0) { boundary = start + newline + 1; break; }
      end = start;
    }
    // Preserve the entire tail on disk before either fixing its delimiter or
    // truncating it. Stream the copy; a malformed legacy record may be huge.
    const quarantine = `${file}.torn-${crypto.randomUUID()}`;
    const output = fs.openSync(quarantine, 'wx', 0o600);
    try {
      for (let position = boundary; position < size;) {
        const count = fs.readSync(fd, block, 0, Math.min(block.length, size - position), position);
        if (!count) throw new Error('Event log changed during tail recovery');
        writeAll(output, block.subarray(0, count));
        position += count;
      }
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
    syncDirectory(path.dirname(file));
    // Preserve valid unterminated JSON as a real event. Anything else was never
    // acknowledged; its quarantined bytes are kept for recovery.
    let valid = true;
    try { JSON.parse(fs.readFileSync(quarantine, 'utf8')); } catch { valid = false; }
    if (valid) fs.writeSync(fd, '\n', size, 'utf8');
    else fs.ftruncateSync(fd, boundary);
    fs.fsyncSync(fd);
    console.warn('[eventlog] Recovered incomplete append boundary', { bytes: size - boundary, retainedEvent: valid });
  } finally { fs.closeSync(fd); }
}

/** What a replay could not use. Everything else was applied. */
export interface ReplayResult {
  /** Lines that could not be read, by file. */
  damaged: Map<string, LogLine[]>;
  /** Entries are gone for good. Leftover Git conflict markers alone cost nothing. */
  lost: boolean;
  /** The snapshot has to be written anew: it is damaged, or two of them were merged. */
  snapshotBroken: boolean;
  /** Parts of the snapshot that aren't here. They may still arrive, so nothing may be built on their absence. */
  missing: string[];
  /** Some entries were written by a newer version of whim. They stay in the log for it. */
  newerVersion: boolean;
  /** The last line has no line ending yet, so more may follow. */
  unterminated: boolean;
}

export function emptyReplayResult(): ReplayResult {
  return { damaged: new Map(), lost: false, snapshotBroken: false, missing: [], newerVersion: false, unterminated: false };
}

const CONFLICT_MARKER = /^(?:<{7}|\|{7}|={7}|>{7})(?: |$)/;

function markDamaged(result: ReplayResult, file: string, line: LogLine, error: unknown): void {
  const lines = result.damaged.get(file) ?? [];
  if (!lines.length) console.warn(`[eventlog] Skipping unreadable entries in ${file}, first at byte ${line.from}:`, error);
  lines.push({ ...line, text: '' });
  result.damaged.set(file, lines);
  if (!CONFLICT_MARKER.test(line.text)) result.lost = true;
}

/**
 * Replay every event under `logRoot` into `db`: the snapshot first, then the
 * segments by date, so the result matches what the live writers produced.
 *
 * Nothing in the log's content makes this fail. A merge, a checkout with other
 * line endings or a damaged disk must cost the entries they touched, not the
 * whole workspace. `appliedOffsets` skips what this database already holds.
 */
export function replayLog(logRoot: string, db: Database.Database, appliedOffsets?: ReadonlyMap<string, number>): ReplayResult {
  const result = emptyReplayResult();
  const files = listLogFiles(logRoot);
  if (files.length === 0) return result;

  // Foreign keys are enforced on the live database, but the log is a
  // chronological record: a snapshot written by an older schema can contain
  // child rows whose parent has since been deleted. So rebuild with enforcement
  // off, then drop the unreachable rows. The pragma is a no-op inside a
  // transaction, hence the toggle out here.
  const fkEnforced = db.pragma('foreign_keys', { simple: true }) === 1;
  if (fkEnforced) db.pragma('foreign_keys = OFF');

  try {
    db.transaction(() => {
      let covered = readSnapshotManifest(logRoot).covered;
      for (const file of files) {
        const applied = appliedOffsets?.get(file);
        if (path.basename(file) === SNAPSHOT_FILENAME) {
          if (applied === undefined) covered = replaySnapshot(file, db, result);
          continue;
        }
        const offset = coveredOffset(logRoot, file, covered);
        replaySegment(file, db, result, applied === undefined ? offset : Math.max(offset ?? 0, applied));
      }
      purgeOrphanedRows(db);
    })();
    return result;
  } finally {
    if (fkEnforced) db.pragma('foreign_keys = ON');
  }
}

/**
 * Delete child rows whose parent no longer exists.
 *
 * These are unreachable either way — every read path joins through the parent
 * — so removing them loses nothing and lets foreign key enforcement be turned
 * back on for the live session.
 */
function purgeOrphanedRows(db: Database.Database): void {
  const relations: Array<{ table: string; column: string; parent: string }> = [
    { table: 'space_events', column: 'space_id', parent: 'spaces' },
    { table: 'canvas_agents', column: 'space_id', parent: 'spaces' },
    { table: 'subagent_tool_calls', column: 'subagent_id', parent: 'subagent_records' },
  ];

  for (const { table, column, parent } of relations) {
    const result = db
      .prepare(
        `DELETE FROM ${table}
         WHERE ${column} IS NOT NULL
           AND ${column} NOT IN (SELECT id FROM ${parent})`
      )
      .run();
    if (result.changes > 0) {
      console.warn(
        `[eventlog] Dropped ${result.changes} orphaned ${table} row(s) with no matching ${parent}`
      );
    }
  }
}

/**
 * Replay one file for compaction, which deletes what it has folded. It
 * therefore stops at anything that a normal replay would skip.
 */
export function replayFileStrictly(file: string, db: Database.Database, start: number | null = 0): void {
  const result = emptyReplayResult();
  if (path.basename(file) === SNAPSHOT_FILENAME) replaySnapshot(file, db, result);
  else replaySegment(file, db, result, start);
  if (result.damaged.size || result.snapshotBroken || result.missing.length || result.newerVersion || result.unterminated) {
    throw new Error(`Not everything in ${file} could be read`);
  }
}

/**
 * Replay a segment from `start`, the end of what the snapshot already holds.
 * Null means the two disagree, so only what is news gets applied.
 */
function replaySegment(file: string, db: Database.Database, result: ReplayResult, start: number | null): void {
  for (const line of readLines(file, start ?? 0)) {
    if (!line.terminated) result.unterminated = true;
    if (!line.text.trim()) continue;
    try {
      applyReadable(db, parseEvent(line.text), result, start === null);
    } catch (error) {
      if (!isBadData(error)) throw error;
      markDamaged(result, file, line, error);
    }
  }
}

/**
 * Apply a snapshot and return the segments it stands for.
 *
 * Its rows are applied even when the checksum is wrong: the segments it
 * replaced are gone, so refusing it would leave the user with nothing.
 */
export function replaySnapshot(file: string, db: Database.Database, result: ReplayResult): CoveredSegment[] {
  const covered = new Map<string, CoveredSegment>();
  const hash = crypto.createHash('sha256');
  let begins = 0;
  let ends = 0;
  let records = 0;
  let expected = 0;
  let intact = true;

  for (const line of readLines(file)) {
    if (!line.text.trim()) continue;
    try {
      const event = parseEvent(line.text);
      if (ends) intact = false;
      if (event.op === 'snapshot.end') {
        ends++;
        expected += Number(event.data.rows) || 0;
        if (intact && event.data.sha256 !== hash.copy().digest('hex')) {
          intact = false;
          result.lost = true;
        }
        continue;
      }
      hash.update(line.text + '\n');
      if (event.op === 'snapshot.begin') {
        if (begins++ || records) intact = false;
        if (event.data.version > 1) result.newerVersion = true;
        for (const entry of parseManifest({ version: 1, covered: event.data.covered, garbage: [] }).covered) covered.set(entry.path, entry);
      } else {
        records++;
        if (event.op === 'snapshot.chunk') replayChunk(path.dirname(file), db, result, event.data);
        else applyReadable(db, event, result, true);
      }
    } catch (error) {
      if (!isBadData(error)) throw error;
      markDamaged(result, file, line, error);
      intact = false;
    }
  }
  // A snapshot from before manifests is one event with neither a start nor an end.
  if (!intact || begins !== ends || !records && !begins) result.snapshotBroken = true;
  if (!ends && (begins || !records) || begins === 1 && ends === 1 && expected > records) result.lost = true;
  return [...covered.values()];
}

function replayChunk(logRoot: string, db: Database.Database, result: ReplayResult, reference: Record<string, any>): void {
  const file = path.join(logRoot, parseSnapshotChunk(reference).path);
  if (!fs.existsSync(file)) {
    result.missing.push(file);
    return;
  }
  try {
    resolveSnapshotChunk(logRoot, reference);
  } catch (error) {
    if (error instanceof MaintenanceInterrupted) throw error;
    // Still read whatever is left of it.
    result.snapshotBroken = result.lost = true;
    if (!result.damaged.has(file)) result.damaged.set(file, []);
  }
  replaySegment(file, db, result, null);
}

/** Whether an event could not be applied because of what it says, not because the database is failing. */
function isBadData(error: unknown): boolean {
  if (error instanceof MaintenanceInterrupted) return false;
  return !(error instanceof Database.SqliteError) || /^SQLITE_(CONSTRAINT|MISMATCH|TOOBIG)/.test(error.code);
}

function applyReadable(db: Database.Database, event: LogEvent, result: ReplayResult, merge: boolean): void {
  let problem: unknown;
  try {
    validateDurableEvent(event);
  } catch (error) {
    if (error instanceof UnsupportedEvent) result.newerVersion = true;
    // An old snapshot is a single line, so one bad row in it must not cost all the others.
    else if (event.op === 'snapshot') problem = error;
    else throw error;
  }
  applyEvent(db, event, merge);
  if (problem) throw problem;
}

/** The table and row an event is about, for events about one row that carries its own version. */
const VERSIONED_ROWS: Record<string, string> = {
  space: 'spaces', canvas_agent: 'canvas_agents', agent_session: 'agent_sessions', subagent: 'subagent_records',
};

/**
 * Whether an event says something the database doesn't already know.
 *
 * Only used where the same history can turn up twice: a segment that another
 * machine added to before this one folded it away, or two snapshots merged into
 * one. There the newest version of a row wins.
 */
function isNews(db: Database.Database, op: string, data: Record<string, any>, ts: string): boolean {
  const table = VERSIONED_ROWS[op.split('.')[0]];
  if (table) {
    const current = prepare(db, `SELECT updated_at FROM ${table} WHERE id = ?`).get(data.id) as { updated_at: string } | undefined;
    if (!current) return op.endsWith('.create') || op.endsWith('.created');
    return String(data.updated_at ?? data.fields?.updated_at ?? ts) > current.updated_at;
  }
  if (op === 'intent_event.log') return !prepare(db, 'SELECT 1 FROM space_events WHERE id = ?').get(data.id);
  if (op.startsWith('subagent_tool.') && data.tool_call_id != null) {
    const current = prepare(db, 'SELECT completed_at FROM subagent_tool_calls WHERE subagent_id = ? AND tool_call_id = ?')
      .get(data.subagent_id, data.tool_call_id) as { completed_at: number | null } | undefined;
    return op === 'subagent_tool.created' ? !current : current?.completed_at === null;
  }
  return op !== 'agent_chat.cleared';
}

/**
 * Apply one event. Updates to a row that no longer exists do nothing: one
 * machine can delete what another was still working on, and both histories end
 * up in the merged log.
 */
function applyEvent(db: Database.Database, event: LogEvent, merge: boolean): void {
  // Backward compatibility: map old 'intent.*' ops to 'space.*'
  const op = event.op.replace(/^intent\./, 'space.');
  // Also normalize old field names in data
  const d = event.data;
  if (d.intent_id !== undefined && d.space_id === undefined) d.space_id = d.intent_id;
  if (merge && op !== 'snapshot' && !isNews(db, op, d, event.ts)) return;

  switch (op) {
    case 'space.create': {
      const d = event.data;
      // Backfill body from raw_text/description for old events
      const body = d.body ?? d.raw_text ?? d.description ?? '';
      prepare(db,
        `INSERT OR REPLACE INTO spaces (id, description, body, raw_text, client, due_at, due_at_utc, recurrence, completed_at, folder, source_skill_id, attachments, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        d.id, d.description, body, d.raw_text ?? null, d.client ?? null,
        d.due_at ?? null, d.due_at_utc ?? null, d.recurrence ?? null,
        d.completed_at ?? null, isSpaceFolderName(d.folder) ? d.folder : null, d.source_skill_id ?? null, d.attachments ?? '[]',
        d.status ?? 'captured',
        d.created_at, d.updated_at,
      );
      break;
    }

    case 'space.update': {
      const d = event.data;
      const fields = d.fields || {};
      const sets: string[] = [];
      const values: any[] = [];

      for (const [key, val] of Object.entries(fields)) {
        if (!ALLOWED_SPACE_FIELDS.has(key) || (key === 'folder' && !isSpaceFolderName(val))) continue;
        sets.push(`${key} = ?`);
        values.push(val ?? null);
      }

      if (sets.length > 0) {
        values.push(d.id);
        prepare(db, `UPDATE spaces SET ${sets.join(', ')} WHERE id = ?`).run(...values);
      }
      break;
    }

    case 'space.assign_folder': {
      const d = event.data;
      if (!isSpaceFolderName(d.folder)) throw new Error('Invalid space folder');
      prepare(db, 'UPDATE spaces SET folder = ?, updated_at = ? WHERE id = ?')
        .run(d.folder, d.updated_at ?? event.ts, d.id);
      break;
    }

    case 'space.delete': {
      prepare(db, 'DELETE FROM spaces WHERE id = ?').run(event.data.id);
      break;
    }

    case 'intent_event.log': {
      const d = event.data;
      prepare(db,
        `INSERT OR REPLACE INTO space_events (id, space_id, event_type, due_at, due_at_utc, completed_at, recurrence_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        d.id, d.space_id, d.event_type,
        d.due_at ?? null, d.due_at_utc ?? null,
        d.completed_at ?? null, d.recurrence_json ?? null,
        d.created_at,
      );
      break;
    }

    case 'canvas_agent.created': {
      const d = event.data;
      prepare(db,
        `INSERT OR REPLACE INTO canvas_agents (id, space_id, selected_text, session_id, pid, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(d.id, d.space_id, d.selected_text, d.session_id, d.pid ?? null, d.status, d.created_at, d.updated_at);
      break;
    }

    case 'canvas_agent.updated': {
      const d = event.data;
      if (d.pid_provided === true || (d.pid !== undefined && d.pid !== null)) {
        prepare(db, 'UPDATE canvas_agents SET status = ?, pid = ?, updated_at = ? WHERE id = ?')
          .run(d.status, d.pid, d.updated_at, d.id);
      } else {
        prepare(db, 'UPDATE canvas_agents SET status = ?, updated_at = ? WHERE id = ?')
          .run(d.status, d.updated_at, d.id);
      }
      break;
    }

    case 'agent_session.created': {
      const d = event.data;
      // Normalize legacy source value: old 'cloud' meant CCA, now 'cca'
      const source = d.source === 'cloud' ? 'cca' : (d.source ?? 'sdk');
      const runLocation = d.run_location === 'cloud' ? 'cloud' : 'local';
      prepare(db,
        `INSERT OR REPLACE INTO agent_sessions (id, session_id, space_id, prompt, status, summary, working_dir, source, persona_handle, quoted_text, comment_thread_id, run_location, cca_job_id, cca_repository, cca_effective_repository, cca_fallback_json, cca_result_json, yolo_mode, model, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        d.id, d.session_id, d.space_id ?? null, d.prompt, d.status ?? 'running',
        d.summary ?? '', d.working_dir ?? null, source, d.persona_handle ?? null,
        d.quoted_text ?? null, d.comment_thread_id ?? null,
        runLocation, d.cca_job_id ?? null, d.cca_repository ?? null,
        d.cca_effective_repository ?? null, d.cca_fallback_json ?? null,
        d.cca_result_json ?? null, d.yolo_mode ? 1 : 0, d.model ?? null, d.created_at, d.updated_at,
      );
      break;
    }

    case 'agent_session.cca_result': {
      const d = event.data;
      prepare(db, 'UPDATE agent_sessions SET cca_result_json = ?, updated_at = ? WHERE id = ?')
        .run(d.cca_result_json ?? null, d.updated_at ?? event.ts, d.id);
      break;
    }

    case 'agent_session.yolo': {
      const d = event.data;
      prepare(db, 'UPDATE agent_sessions SET yolo_mode = ?, updated_at = ? WHERE id = ?')
        .run(d.yolo_mode ? 1 : 0, d.updated_at, d.id);
      break;
    }

    case 'agent_session.updated': {
      const d = event.data;
      const sets = ['updated_at = ?'];
      const values: Array<string | null> = [d.updated_at ?? event.ts];
      for (const key of ['status', 'summary', 'session_id', 'run_location', 'model']) {
        if (d[key] != null) {
          sets.push(`${key} = ?`);
          values.push(d[key]);
        }
      }
      prepare(db, `UPDATE agent_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values, d.id);
      if (d.session_id != null) {
        prepare(db, 'UPDATE canvas_agents SET session_id = ?, updated_at = ? WHERE id = ?')
          .run(d.session_id, d.updated_at ?? event.ts, d.id);
      }
      break;
    }

    case 'agent_session.deleted': {
      const d = event.data;
      prepare(db, 'DELETE FROM agent_sessions WHERE id = ?').run(d.id);
      prepare(db, 'DELETE FROM agent_chat_events WHERE agent_id = ?').run(d.id);
      break;
    }

    case 'agent_chat.cleared': {
      prepare(db, 'DELETE FROM agent_chat_events WHERE agent_id = ?').run(d.agent_id);
      break;
    }

    case 'agent_chat.appended': {
      const d = event.data;
      const existing = prepare(db,
        'SELECT event_id, type, timestamp, payload FROM agent_chat_events WHERE agent_id = ? AND seq = ?',
      ).get(d.agent_id, d.seq) as { event_id: string | null; type: string; timestamp: string; payload: string } | undefined;
      const row = { event_id: d.event_id ?? null, type: d.type, timestamp: d.timestamp ?? event.ts, payload: d.payload ?? '{}' };
      if (existing && existing.event_id === row.event_id && existing.type === row.type &&
          existing.timestamp === row.timestamp && existing.payload === row.payload) break;
      if (existing && row.event_id !== null &&
          prepare(db, 'SELECT 1 FROM agent_chat_events WHERE agent_id = ? AND event_id = ?').get(d.agent_id, row.event_id)) break;
      // The same chat continued on two machines: keep both parts, one after the other.
      const seq = !existing ? d.seq : (prepare(db, 'SELECT MAX(seq) AS last FROM agent_chat_events WHERE agent_id = ?')
        .get(d.agent_id) as { last: number }).last + 1;
      prepare(db,
        `INSERT INTO agent_chat_events (agent_id, seq, event_id, type, timestamp, payload)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(d.agent_id, seq, row.event_id, row.type, row.timestamp, row.payload);
      break;
    }

    case 'subagent.created': {
      const d = event.data;
      prepare(db,
        `INSERT OR REPLACE INTO subagent_records (id, parent_agent_id, tool_call_id, agent_name, display_name, description, agent_type, status, started_at, completed_at, duration_ms, model, total_tokens, total_tool_calls, error, streaming_content, streaming_content_path, turns_json, turns_path, progress_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        d.id, d.parent_agent_id, d.tool_call_id ?? null, d.agent_name,
        d.display_name ?? null, d.description ?? null, d.agent_type ?? null,
        d.status ?? 'running', d.started_at, d.completed_at ?? null,
        d.duration_ms ?? null, d.model ?? null, d.total_tokens ?? null,
        d.total_tool_calls ?? null, d.error ?? null,
        d.streaming_content ?? '', d.streaming_content_path ?? null,
        d.turns_json ?? '[]', d.turns_path ?? null,
        d.progress_json ?? '{}',
        d.created_at, d.updated_at,
      );
      break;
    }

    case 'subagent.updated': {
      const d = event.data;
      const sets: string[] = ['updated_at = ?'];
      const values: any[] = [d.updated_at ?? event.ts];
      for (const key of ['status', 'completed_at', 'duration_ms', 'model', 'total_tokens', 'total_tool_calls', 'error', 'progress_json']) {
        if (d[key] !== undefined) {
          sets.push(`${key} = ?`);
          values.push(d[key] ?? null);
        }
      }
      // streaming_content + streaming_content_path are paired: when either
      // is present in the event, write both columns to keep them in sync.
      if (d.streaming_content !== undefined || d.streaming_content_path !== undefined) {
        sets.push('streaming_content = ?', 'streaming_content_path = ?');
        values.push(d.streaming_content ?? '', d.streaming_content_path ?? null);
      }
      if (d.turns_json !== undefined || d.turns_path !== undefined) {
        sets.push('turns_json = ?', 'turns_path = ?');
        values.push(d.turns_json ?? '[]', d.turns_path ?? null);
      }
      values.push(d.id);
      prepare(db, `UPDATE subagent_records SET ${sets.join(', ')} WHERE id = ?`).run(...values);
      break;
    }

    case 'subagent_tool.created': {
      const d = event.data;
      prepare(db,
        `INSERT INTO subagent_tool_calls (subagent_id, parent_agent_id, tool_call_id, tool_name, arguments_json, result, result_path, success, error, started_at, completed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        d.subagent_id, d.parent_agent_id, d.tool_call_id ?? null, d.tool_name,
        d.arguments_json ?? null, d.result ?? null, d.result_path ?? null,
        d.success ?? 1, d.error ?? null,
        d.started_at ?? null, d.completed_at ?? null, d.created_at,
      );
      break;
    }

    case 'subagent_tool.updated': {
      const d = event.data;
      const sets: string[] = [];
      const values: any[] = [];
      for (const key of ['success', 'error', 'completed_at']) {
        if (d[key] !== undefined) {
          sets.push(`${key} = ?`);
          values.push(d[key] ?? null);
        }
      }
      if (d.result !== undefined || d.result_path !== undefined) {
        sets.push('result = ?', 'result_path = ?');
        values.push(d.result ?? null, d.result_path ?? null);
      }
      if (sets.length > 0) {
        values.push(d.subagent_id, d.tool_call_id);
        prepare(db, `UPDATE subagent_tool_calls SET ${sets.join(', ')} WHERE subagent_id = ? AND tool_call_id = ?`).run(...values);
      }
      break;
    }

    case 'snapshot': {
      let problem: unknown;
      for (const [key, rows] of Object.entries(event.data)) {
        const table = (key === 'intents' ? 'spaces' : key === 'intent_events' ? 'space_events' : key) as SnapshotTable;
        if (!SNAPSHOT_OPERATIONS[table] || !Array.isArray(rows)) continue;
        for (const row of rows) {
          const data = { ...row };
          if (['canvas_agents', 'agent_sessions', 'subagent_records'].includes(table)) {
            data.status ??= 'completed';
          }
          try {
            applyEvent(db, { ts: event.ts, op: SNAPSHOT_OPERATIONS[table], data }, merge);
          } catch (error) {
            if (!isBadData(error)) throw error;
            problem ??= error;
          }
        }
      }
      if (problem) throw problem;
      break;
    }
  }
}
