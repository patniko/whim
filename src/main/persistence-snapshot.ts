import * as fs from 'fs';
import { checkMaintenanceInterrupt, MaintenanceInterrupted } from './maintenance-interrupt';
import * as path from 'path';
import * as crypto from 'crypto';
import { MAX_SEGMENT_BYTES, SNAPSHOT_FILENAME } from './log-store';

export interface SnapshotChunk {
  path: string;
  bytes: number;
  sha256: string;
}

export interface CoveredSegment {
  path: string;
  bytes: number;
  sha256: string;
}

export interface SnapshotManifest {
  version: 1;
  covered: CoveredSegment[];
  garbage: string[];
  chunked?: true;
}

export interface ByteRange {
  from: number;
  to: number;
}

/** A line of a log file. The range includes its line ending, the text doesn't. */
export interface LogLine extends ByteRange {
  text: string;
  terminated: boolean;
}

/** Memory is bounded by a single JSONL record, including for legacy large snapshots. */
export function* readLines(file: string, start = 0): Generator<LogLine> {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = start;
    let lineStart = start;
    let parts: Buffer[] = [];
    let bytes: number;
    // Git may have checked the file out with CRLF.
    const line = (terminated: boolean, to: number): LogLine => {
      const result = { text: Buffer.concat(parts).toString('utf8').replace(/\r$/, ''), terminated, from: lineStart, to };
      parts = [];
      lineStart = to;
      return result;
    };
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, position)) > 0) {
      checkMaintenanceInterrupt();
      let from = 0;
      for (let i = 0; i < bytes; i++) {
        if (buffer[i] !== 10) continue;
        parts.push(Buffer.from(buffer.subarray(from, i)));
        from = i + 1;
        yield line(true, position + from);
      }
      if (from < bytes) parts.push(Buffer.from(buffer.subarray(from, bytes)));
      position += bytes;
    }
    if (parts.length) yield line(false, position);
  } finally {
    fs.closeSync(fd);
  }
}

/** Take some bytes out of a file, given in order. Everything else stays exactly as it is. */
export function removeRanges(file: string, ranges: readonly ByteRange[]): void {
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const input = fs.readFileSync(file);
  try {
    const output = fs.openSync(temporary, 'wx');
    try {
      let position = 0;
      for (const { from, to } of ranges) {
        writeAll(output, input.subarray(position, from));
        position = to;
      }
      writeAll(output, input.subarray(position));
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  syncDirectory(path.dirname(file));
}

export function hashFile(file: string, bytes = fs.statSync(file).size): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const hash = crypto.createHash('sha256');
    let position = 0;
    while (position < bytes) {
      checkMaintenanceInterrupt();
      const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, bytes - position), position);
      if (!read) throw new Error(`Log changed while hashing: ${file}`);
      hash.update(buffer.subarray(0, read));
      position += read;
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export function parseManifest(value: unknown): SnapshotManifest {
  if (!value || typeof value !== 'object') throw new Error('Invalid snapshot manifest');
  const manifest = value as Partial<SnapshotManifest>;
  if (manifest.version !== 1 || !Array.isArray(manifest.covered) || !Array.isArray(manifest.garbage)) {
    throw new Error('Unsupported snapshot manifest');
  }
  if (Object.keys(manifest).some(key => !['version', 'covered', 'garbage', 'chunked'].includes(key)) ||
      (manifest.chunked !== undefined && manifest.chunked !== true)) {
    throw new Error('Unsupported snapshot manifest field');
  }
  const seen = new Set<string>();
  for (const entry of manifest.covered) {
    if (!entry || typeof entry.path !== 'string' ||
        !/^\d{4}-\d{2}\/events-\d+\.jsonl$/.test(entry.path) ||
        !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 ||
        typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        seen.has(entry.path)) {
      throw new Error('Invalid covered segment in snapshot');
    }
    seen.add(entry.path);
  }
  if (manifest.garbage.some((entry) => typeof entry !== 'string' || !isContentFilename(entry))) {
    throw new Error('Invalid snapshot garbage path');
  }
  return { version: 1, covered: manifest.covered, garbage: manifest.garbage, ...(manifest.chunked ? { chunked: true } : {}) };
}

/** Empty when there is no snapshot, or when it is a legacy or damaged one. Replaying it tells which. */
export function readSnapshotManifest(logRoot: string): SnapshotManifest {
  const file = path.join(logRoot, SNAPSHOT_FILENAME);
  if (fs.existsSync(file)) {
    for (const line of readLines(file)) {
      if (!line.text.trim()) continue;
      try {
        const event = JSON.parse(line.text);
        if (event.op === 'snapshot.begin') return parseManifest(event.data);
      } catch (error) {
        if (error instanceof MaintenanceInterrupted) throw error;
      }
      break;
    }
  }
  return { version: 1, covered: [], garbage: [] };
}

export function parseSnapshotChunk(value: unknown): SnapshotChunk {
  if (!value || typeof value !== 'object') throw new Error('Invalid snapshot chunk');
  const chunk = value as Partial<SnapshotChunk>;
  if (typeof chunk.path !== 'string' || typeof chunk.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(chunk.sha256) || chunk.path !== `snapshots/${chunk.sha256}.jsonl` ||
      typeof chunk.bytes !== 'number' || !Number.isSafeInteger(chunk.bytes) ||
      chunk.bytes <= 0 || chunk.bytes > MAX_SEGMENT_BYTES ||
      Object.keys(chunk).some(key => !['path', 'bytes', 'sha256'].includes(key))) {
    throw new Error('Invalid snapshot chunk');
  }
  return { path: chunk.path, bytes: chunk.bytes, sha256: chunk.sha256 };
}

/** The file of a chunk, after checking that it is the one the snapshot means. */
export function resolveSnapshotChunk(logRoot: string, value: unknown): string {
  const chunk = parseSnapshotChunk(value);
  const file = path.join(logRoot, chunk.path);
  if (matchingPrefix(file, chunk) !== fs.statSync(file).size) throw new Error(`Corrupt snapshot chunk: ${file}`);
  return file;
}

/** Referenced immutable chunks are replay inputs, but are not append-only log segments. */
export function snapshotChunkFiles(logRoot: string): string[] {
  if (!readSnapshotManifest(logRoot).chunked) return [];
  const root = path.join(logRoot, SNAPSHOT_FILENAME);
  const files = new Set<string>();
  if (fs.existsSync(root)) {
    for (const line of readLines(root)) {
      if (!line.text.includes('"snapshot.chunk"')) continue;
      try {
        const event = JSON.parse(line.text);
        if (event.op === 'snapshot.chunk') files.add(path.join(logRoot, parseSnapshotChunk(event.data).path));
      } catch (error) {
        // Replaying the snapshot reports what is wrong with it.
        if (error instanceof MaintenanceInterrupted) throw error;
      }
    }
  }
  return [...files].filter(file => fs.existsSync(file));
}

export function segmentCoverage(logRoot: string, file: string): CoveredSegment {
  const bytes = fs.statSync(file).size;
  return { path: path.relative(logRoot, file).split(path.sep).join('/'), bytes, sha256: hashFile(file, bytes) };
}

/**
 * Where the first `bytes` of a file end, if they still have this hash. Git can
 * convert line endings on checkout, which moves offsets but changes no event.
 */
function matchingPrefix(file: string, { bytes, sha256 }: { bytes: number; sha256: string }): number | null {
  if (fs.statSync(file).size >= bytes && hashFile(file, bytes) === sha256) return bytes;
  const hash = crypto.createHash('sha256');
  let length = 0;
  for (const line of readLines(file)) {
    const text = line.text + '\n';
    length += Buffer.byteLength(text);
    if (length > bytes) return null;
    hash.update(text);
    if (length === bytes) return hash.digest('hex') === sha256 ? line.to : null;
  }
  return null;
}

/**
 * How far into a segment the snapshot already reaches. Null when it can't be
 * told, so that only what is news may be applied: two machines can add different
 * events to a segment before one compacts it, and a segment can arrive after
 * later ones were folded away.
 */
export function coveredOffset(logRoot: string, file: string, covered: readonly CoveredSegment[]): number | null {
  const segment = path.relative(logRoot, file).split(path.sep).join('/');
  const entry = covered.find(other => other.path === segment);
  if (entry) return matchingPrefix(file, entry);
  return covered.some(other => other.path > segment) ? null : 0;
}

export function isContentFilename(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..' && /^[A-Za-z0-9._-]+$/.test(value);
}

export function writeAll(fd: number, text: string | Buffer): void {
  const bytes = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (!written) throw new Error('Incomplete persistence write');
    offset += written;
  }
}

/** Windows does not expose directory fsync through Node. File fsync still precedes rename. */
export function syncDirectory(directory: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
