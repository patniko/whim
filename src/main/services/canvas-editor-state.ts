/**
 * Reading and changing canvases, whatever they are: a space's canvas, a page, a
 * workspace file or a skill.
 *
 * Several windows and browsers can have the same document open while agents
 * edit it. Nobody waits for anybody: each save says which text it started from,
 * and if the file has moved on since, both sets of changes are merged.
 */
import * as path from 'path';
import type { CanvasSaveResult } from '../../shared/ipc-contract';
import { mergeCanvasDocuments, type MergeText } from '../../shared/canvas-document';
import { merge3Async } from '../../shared/text-merge-node';
import { announceDocument, documentOpened, withDocumentFile, type DocumentFile } from '../canvas-watcher';
import { notifyAllWindows } from '../notify';
import { getOpenWorkspace, getSkill, prepareSpaceFolder, readDocument, writeDocument } from '../storage';
import { commitNow, followMovedFile, getDocumentVersion, isPathContainedBy, resolvePagePath, resolveSpaceFolder, UserFacingError } from '../workspace';
import { parseSyntheticPageId } from './comment-launch-target';

const FILE_PREFIX = '__file__';
const SKILL_PREFIX = '__skill__';
const MAX_ATTEMPTS = 5;

/**
 * What this process last gave out for a document. Only for a caller that
 * doesn't say which text it started from; every client of whim does.
 */
const lastServed = new Map<string, string>();
/** Two workspaces can have a skill with the same id. */
const servedKey = (documentId: string) => `${getOpenWorkspace()}\n${documentId}`;

function rememberServed(documentId: string, content: string): void {
  const key = servedKey(documentId);
  lastServed.delete(key);
  lastServed.set(key, content);
  if (lastServed.size > 64) lastServed.delete(lastServed.keys().next().value!);
}

/** The document can't be reached, so what a client still shows may be the only copy of it. */
class DocumentUnavailable extends Error {}

const deleted = (documentId: string) => new DocumentUnavailable(
  documentId.startsWith(FILE_PREFIX) ? 'This file was moved or deleted.'
    : documentId.startsWith(SKILL_PREFIX) ? 'This skill was deleted.'
      : parseSyntheticPageId(documentId) ? 'This page was deleted.'
        : 'This space was deleted.');

/** Find the file behind a document id. */
export async function resolveDocument(documentId: string): Promise<DocumentFile> {
  const workspace = getOpenWorkspace();
  if (!workspace) throw new DocumentUnavailable('No workspace is open.');

  if (documentId.startsWith(FILE_PREFIX)) {
    let filePath = '';
    try { filePath = decodeURIComponent(documentId.slice(FILE_PREFIX.length)); } catch { /* refused below */ }
    // The id can come from a browser, so it must not reach beyond the workspace.
    if (!path.isAbsolute(filePath) || !/\.md$/i.test(filePath) || !isPathContainedBy(workspace, filePath)) {
      throw new DocumentUnavailable("This isn't a Markdown file in your workspace, so whim can't open it.");
    }
    filePath = followMovedFile(workspace, filePath);
    return { documentId, workspace, filePath, folder: path.dirname(filePath) };
  }

  if (documentId.startsWith(SKILL_PREFIX)) {
    const skill = await getSkill(documentId.slice(SKILL_PREFIX.length));
    if (!skill) throw deleted(documentId);
    return { documentId, workspace, filePath: skill.filePath, folder: null };
  }

  const page = parseSyntheticPageId(documentId);
  const spaceId = page?.realSpaceId ?? documentId;
  const name = await prepareSpaceFolder(workspace, spaceId);
  if (!name) throw deleted(documentId);
  const folder = resolveSpaceFolder(workspace, name);
  if (!page) return { documentId, workspace, filePath: path.join(folder, 'canvas.md'), folder, spaceId };
  const pagePath = resolvePagePath(workspace, name, page.pageName);
  if ('error' in pagePath) throw new UserFacingError("This page's name can't be used.");
  return { documentId, workspace, filePath: pagePath.path, folder };
}

/**
 * Work on a document while nothing else in whim does. If the file changes
 * underneath, or its space moves to the archive, `run` starts over with what is
 * there then, so it must not have changed anything by that point.
 */
async function withDocument<T>(documentId: string, run: (document: DocumentFile) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const document = await resolveDocument(documentId);
    try {
      return await withDocumentFile(document.filePath, () => run(document));
    } catch (error) {
      const isMissing = String(error).includes('ENOENT');
      if (!isMissing && !String(error).includes('merge_stale')) throw error;
      if (attempt >= MAX_ATTEMPTS) throw isMissing ? deleted(documentId) : error;
    }
  }
}

const readExisting = ({ filePath, workspace }: DocumentFile) => readDocument(filePath, workspace);

/** A document's text, or undefined if its file doesn't exist. */
async function readText(document: DocumentFile): Promise<string | undefined> {
  try {
    return await readExisting(document);
  } catch (error) {
    if (String(error).includes('ENOENT')) return undefined;
    throw error;
  }
}

/** Replace a file, provided it still holds `expected`, and show the result wherever it is open. */
async function writeText(document: DocumentFile, content: string, expected: string | undefined): Promise<void> {
  const { filePath, workspace: root, spaceId } = document;
  const { titleChanged, title } = await writeDocument({ filePath, root, content, expected, spaceId });
  announceDocument(document, content);
  if (titleChanged) notifyAllWindows('space:title-updated', { spaceId, title });
}

/** Long texts merge in a worker. Line endings that a checkout converted are not an edit. */
const mergeText: MergeText = async (base, ours, theirs) => {
  const [b, o, t] = [base, ours, theirs].map(text => text.replace(/\r\n/g, '\n'));
  return (await merge3Async(b, o, t)).merged;
};

/** A document's text, for whim itself. Empty when the file doesn't exist. */
export async function readDocumentText(documentId: string): Promise<string> {
  return await readText(await resolveDocument(documentId)) ?? '';
}

/** Read a document for a client that will show it, and keep the client up to date. */
export async function openDocument(documentId: string): Promise<string> {
  return withDocument(documentId, async document => {
    const content = await readExisting(document);
    rememberServed(documentId, content);
    documentOpened(document, content);
    return content;
  });
}

/**
 * Store what a client has now. `base` is the text it started from. The result
 * has `content` when the stored text differs from what was sent.
 */
export async function saveDocument(documentId: string, content: string, base?: string): Promise<CanvasSaveResult> {
  try {
    const stored = await withDocument(documentId, async document => {
      const disk = await readText(document);
      const start = base ?? lastServed.get(servedKey(documentId));
      let merged = content;
      if (disk !== undefined && disk !== content) {
        if (start === undefined) throw new UserFacingError('This canvas was changed somewhere else. Copy your changes, then open it again.');
        merged = await mergeCanvasDocuments(start, content, disk, mergeText);
      }
      if (merged !== disk) await writeText(document, merged, disk);
      if (base === undefined) rememberServed(documentId, merged);
      return merged;
    });
    return stored === content ? { success: true } : { success: true, content: stored };
  } catch (error) {
    const reason = describeDocumentError(error, "whim couldn't save this. Your text is still here.");
    return { success: false, error: error instanceof DocumentUnavailable ? `${reason} Copy your text to keep it.` : reason };
  }
}

/**
 * Change a document from the main process, such as to add an agent's reply to
 * its comment thread, and show the result wherever it is open. Works whether or
 * not a window has the document. The id is enough to find the file, even when
 * the space was completed while the agent worked. Returns whether it changed.
 */
export async function editDocument(
  { documentId }: { documentId: string; filePath?: string; workspace?: string },
  edit: (content: string) => string,
): Promise<boolean> {
  return withDocument(documentId, async document => {
    const current = await readExisting(document);
    const content = edit(current);
    if (content === current) return false;
    await writeText(document, content, current);
    return true;
  });
}

/** Go back to an earlier version. The current one goes into the history first, so nothing is lost. */
export async function restoreDocument(documentId: string, sha: string): Promise<{ success: boolean; error?: string }> {
  try {
    await withDocument(documentId, async document => {
      const { workspace, filePath } = document;
      const current = await readText(document);
      try {
        await commitNow(workspace);
        // Git leaves out what it ignores, and folders that are repositories themselves.
        const saved = await getDocumentVersion(workspace, filePath, 'HEAD').catch(() => undefined);
        if (current !== undefined && saved?.replace(/\r\n/g, '\n') !== current.replace(/\r\n/g, '\n')) {
          throw new UserFacingError("Git doesn't track this file.");
        }
      } catch (error) {
        throw new UserFacingError(`The current version couldn't be saved first, so nothing was restored. ${(error as Error).message}`);
      }
      const restored = await getDocumentVersion(workspace, filePath, sha);
      if (restored === current) return;
      await writeText(document, restored, current);
      // The version is back either way; a failed commit shows in the sync status.
      await commitNow(workspace, time => `space: restore to ${sha.slice(0, 7)} (${time})`).catch(() => {});
    });
    return { success: true };
  } catch (error) {
    return { success: false, error: describeDocumentError(error, "This version couldn't be restored. Try again.") };
  }
}

/** Say what went wrong in words the user can act on. Clients show them as they are. */
export function describeDocumentError(error: unknown, fallback: string): string {
  if (error instanceof DocumentUnavailable || error instanceof UserFacingError) return error.message;
  console.error('[canvas]', error);
  const text = String(error);
  if (/ENOSPC/.test(text)) return 'Your disk is full. Free up some space and try again.';
  if (/EACCES|EPERM|EROFS/.test(text)) return "whim isn't allowed to change this file.";
  if (/document_too_large/.test(text)) return 'whim can open and save documents up to 8 MB. Move part of this one to another file.';
  if (/merge_resource_limit|merge_timeout/.test(text)) {
    return 'This canvas was changed somewhere else too, and it is too long to combine both versions. Copy your changes, then open it again.';
  }
  return fallback;
}
