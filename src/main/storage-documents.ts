import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { ensureSpaceCanvas, initSpaceCanvas, isPathContainedBy } from './workspace';
import { assignSpaceFolder, getSpace, updateCanvasContent } from './database';
import { syncDirectory, writeAll } from './persistence-snapshot';

/** The longest document whim opens or saves. What it saves it must be able to open again. */
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

/**
 * The name of a space's folder, or null when there is no such space. Creates
 * what is missing: capture returns before the folder is written, and spaces from
 * before canvases never had one.
 */
export function prepareSpaceFolder(workspaceRoot: string, spaceId: string): string | null {
  const space = getSpace(spaceId);
  if (!space) return null;
  let folder = space.folder;
  if (folder) {
    ensureSpaceCanvas(workspaceRoot, folder, space.body);
  } else {
    folder = initSpaceCanvas(workspaceRoot, spaceId, space.description, space.body);
    assignSpaceFolder(spaceId, folder);
  }
  return folder;
}

function documentMatches(filePath: string, expected: string | undefined): boolean {
  let fd: number;
  try { fd = fs.openSync(filePath, 'r'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return expected === undefined;
    throw error;
  }
  try {
    if (expected === undefined) return false;
    const bytes = Buffer.from(expected);
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    for (;;) {
      const count = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!count) return position === bytes.length;
      if (!chunk.subarray(0, count).equals(bytes.subarray(position, position + count))) return false;
      position += count;
    }
  } finally { fs.closeSync(fd); }
}

export interface DocumentWrite {
  filePath: string;
  root: string;
  content: string;
  expected: string | undefined;
  spaceId?: string;
  strict?: boolean;
}

export function checkDocumentPath(root: string, filePath: string): void {
  if (!isPathContainedBy(root, filePath)) throw new Error('Document is outside the permitted workspace');
  let current = root;
  for (const part of path.relative(root, filePath).split(path.sep)) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Symbolic-link paths are not authorized.');
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('The owned canvas must be an ordinary, unlinked file.');
}

export function readDocument(filePath: string, root: string, strict = false): string {
  if (!isPathContainedBy(root, filePath)) throw new Error('Document is outside the permitted workspace');
  if (strict) checkDocumentPath(root, filePath);
  if (fs.statSync(filePath).size > MAX_DOCUMENT_BYTES) throw new Error('document_too_large');
  return fs.readFileSync(filePath, 'utf8');
}

/** Compare and durably publish in the sole persistence owner, then update the projection. */
export function writeDocument(input: DocumentWrite): { title?: string; titleChanged?: boolean } {
  if (!isPathContainedBy(input.root, input.filePath)) throw new Error('Document is outside the permitted workspace');
  if (Buffer.byteLength(input.content) > MAX_DOCUMENT_BYTES) throw new Error('document_too_large');
  if (input.strict) checkDocumentPath(input.root, input.filePath);
  if (!documentMatches(input.filePath, input.expected)) throw new Error('merge_stale: Disk changed; retry saving.');
  let mode = 0o600;
  try { mode = fs.statSync(input.filePath).mode & 0o777; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const target = fs.existsSync(input.filePath) ? fs.realpathSync(input.filePath) : input.filePath;
  const temporary = path.join(path.dirname(target), `.whim-save-${randomUUID()}`);
  try {
    const fd = fs.openSync(temporary, 'wx', mode);
    try {
      writeAll(fd, input.content);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!isPathContainedBy(input.root, target) || !documentMatches(target, input.expected)) {
      throw new Error('merge_stale: Disk changed; retry saving.');
    }
    if (input.strict) checkDocumentPath(input.root, input.filePath);
    fs.renameSync(temporary, target);
    syncDirectory(path.dirname(target));
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return input.spaceId ? updateCanvasContent(input.spaceId, input.content) : {};
}
