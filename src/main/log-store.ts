/**
 * Where the event log's files are. See `persistence/README.md` for what is in them.
 *
 *     events/
 *       snapshot.jsonl            what older segments said, folded together
 *       YYYY-MM/events-001.jsonl  segments; the next one starts after 25 MB
 *
 * Segments are numbered, so two computers that start one at the same time give
 * it the same name and Git joins what both wrote. Replay goes by month and
 * number, not by the time in each event.
 */
import * as fs from 'fs';
import * as path from 'path';

/** The next append after this size starts a new segment, well below the 50 MB that whim commits per file. */
export const MAX_SEGMENT_BYTES = 25 * 1024 * 1024;

/** Written by compaction. */
export const SNAPSHOT_FILENAME = 'snapshot.jsonl';

/** The whole log before it was split up. It is moved into the tree when the workspace is opened. */
export const LEGACY_LOG_FILENAME = 'events.jsonl';

/** Directory name relative to `.whim/`. */
export const LOG_ROOT_DIRNAME = 'events';

/** Build a workspace-relative segment filename (`events-001.jsonl`, …). */
export function segmentFilename(n: number): string {
  return `events-${String(n).padStart(3, '0')}.jsonl`;
}

/** Build the bucket directory name from a Date (`2026-05`). */
export function monthBucket(now: Date): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/** Convenience: `<whim>/events/`. */
export function getLogRoot(whimDir: string): string {
  return path.join(whimDir, LOG_ROOT_DIRNAME);
}

/** The segment to append the next event to: this month's last one, or a new one if there is none or it is full. */
export function resolveActiveSegment(logRoot: string, now: Date = new Date()): string {
  const bucket = path.join(logRoot, monthBucket(now));
  if (!fs.existsSync(bucket)) {
    fs.mkdirSync(bucket, { recursive: true });
  }

  const segments = listSegmentNumbers(bucket);
  if (segments.length === 0) {
    return path.join(bucket, segmentFilename(1));
  }
  const last = segments[segments.length - 1];
  const lastPath = path.join(bucket, segmentFilename(last));
  let size = 0;
  try {
    size = fs.statSync(lastPath).size;
  } catch {
    // Missing file but in the listing — race or external delete. Treat as 0.
  }
  if (size >= MAX_SEGMENT_BYTES) {
    return path.join(bucket, segmentFilename(last + 1));
  }
  return lastPath;
}

/**
 * List every log file under `logRoot` in chronological replay order:
 * snapshot first (if present), then month buckets in sorted order, with
 * segments inside each bucket in numeric order.
 *
 * Returns an empty array when the tree doesn't exist yet.
 */
export function listLogFiles(logRoot: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(logRoot)) return out;

  const snapshot = path.join(logRoot, SNAPSHOT_FILENAME);
  if (fs.existsSync(snapshot)) out.push(snapshot);

  const entries = fs.readdirSync(logRoot, { withFileTypes: true });
  const buckets = entries
    .filter((e) => e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
    .map((e) => e.name)
    .sort();

  for (const bucket of buckets) {
    const bucketDir = path.join(logRoot, bucket);
    for (const n of listSegmentNumbers(bucketDir)) {
      out.push(path.join(bucketDir, segmentFilename(n)));
    }
  }
  return out;
}

/**
 * One-shot migration: move a legacy `<whim>/events.jsonl` into the tree.
 * The legacy file becomes `events/<first-event-month>/events-001.jsonl`.
 *
 * Idempotent: no-op if the legacy file is missing or empty, or if a
 * segment-001 already exists in the target bucket (already migrated).
 *
 * Returns the new path when a move happened, otherwise null.
 */
export function migrateLegacyEventLog(whimDir: string): string | null {
  const legacyPath = path.join(whimDir, LEGACY_LOG_FILENAME);
  if (!fs.existsSync(legacyPath)) return null;

  const stat = fs.statSync(legacyPath);
  if (stat.size === 0) {
    // Empty legacy file: drop it silently to keep the tree clean.
    try { fs.unlinkSync(legacyPath); } catch { /* non-fatal */ }
    return null;
  }

  const firstMonth = readFirstEventMonth(legacyPath) ?? monthBucket(new Date(stat.mtimeMs));
  const logRoot = getLogRoot(whimDir);
  const bucketDir = path.join(logRoot, firstMonth);
  fs.mkdirSync(bucketDir, { recursive: true });

  const target = path.join(bucketDir, segmentFilename(1));
  if (fs.existsSync(target)) {
    // Already migrated (or another client got here first). Don't clobber.
    return null;
  }

  fs.renameSync(legacyPath, target);
  return target;
}

/**
 * Parse the first line of `legacyPath` and extract its `ts` month
 * (`YYYY-MM`). Returns null if the first line is missing or unparseable.
 */
function readFirstEventMonth(legacyPath: string): string | null {
  try {
    const fd = fs.openSync(legacyPath, 'r');
    try {
      const buf = Buffer.alloc(2048);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      const slice = buf.slice(0, bytes).toString('utf8');
      const newline = slice.indexOf('\n');
      const firstLine = newline >= 0 ? slice.slice(0, newline) : slice;
      const event = JSON.parse(firstLine);
      if (event && typeof event.ts === 'string') {
        return event.ts.slice(0, 7); // 'YYYY-MM'
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Corrupt or unreadable — fall back to mtime.
  }
  return null;
}

/** Enumerate `events-NNN.jsonl` numbers in a bucket in ascending order. */
function listSegmentNumbers(bucketDir: string): number[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(bucketDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const nums: number[] = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const m = /^events-(\d+)\.jsonl$/.exec(e.name);
    if (m) nums.push(parseInt(m[1], 10));
  }
  nums.sort((a, b) => a - b);
  return nums;
}
