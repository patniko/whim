/**
 * Keeps open canvases showing what is on disk.
 *
 * Remembers which documents were opened most recently, and tells every window
 * and browser when one of them changes: through a save, an agent, another app
 * or Git. That only makes updates prompt. A client that misses one still can't
 * lose anything, because it sends the text it started from with every save. So
 * nothing here counts who has a document open.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { notifyAllWindows } from './notify';
import { readDocument, updateCanvasContent } from './storage';
import { followMovedFile } from './workspace';

export interface DocumentFile {
  documentId: string;
  workspace: string;
  filePath: string;
  /** Where its uploads and relative links are. Skills have no such folder. */
  folder: string | null;
  /** Set for a space's main canvas, whose title and search text follow the file. */
  spaceId?: string;
}

interface OpenDocument extends DocumentFile {
  key: string;
  /** Hash of the text every client was last told about. */
  seen: string;
}

const MAX_OPEN_DOCUMENTS = 64;
const DEBOUNCE_MS = 250;

/** By document id, most recently opened last. Two ids can name the same file. */
const openDocuments = new Map<string, OpenDocument>();
const pendingChecks = new Map<string, ReturnType<typeof setTimeout>>();
const queues = new Map<string, Promise<unknown>>();
let watched: { root: string; watcher: fs.FSWatcher } | undefined;

/** One key per file, however its path is spelled. */
function fileKey(filePath: string): string {
  try { return fs.realpathSync.native(filePath); } catch { return path.resolve(filePath); }
}

function hashText(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** Do one thing at a time with a file, so that updates are announced in the order they happened. */
export function withDocumentFile<T>(filePath: string, run: () => Promise<T>): Promise<T> {
  const key = fileKey(filePath);
  const result = (queues.get(key) ?? Promise.resolve()).then(run, run);
  const settled = result.then(() => {}, () => {});
  queues.set(key, settled);
  void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
  return result;
}

/** Tell every window and browser what a document now contains, under every id it is open as. */
export function announceDocument(document: DocumentFile, content: string): void {
  const key = fileKey(document.filePath);
  const seen = hashText(content);
  const known = openDocuments.get(document.documentId);
  if (known) Object.assign(known, document, { key });
  const ids = new Set([document.documentId]);
  for (const open of openDocuments.values()) {
    if (open.key !== key) continue;
    open.seen = seen;
    ids.add(open.documentId);
  }
  for (const spaceId of ids) notifyAllWindows('canvas:content-updated', { spaceId, content });
}

/** Remember a document that was just read, and keep telling its readers about changes. */
export function documentOpened(document: DocumentFile, content: string): void {
  const key = fileKey(document.filePath);
  const seen = hashText(content);
  const isStale = [...openDocuments.values()].some(open => open.key === key && open.seen !== seen);
  openDocuments.delete(document.documentId);
  openDocuments.set(document.documentId, { ...document, key, seen });
  if (openDocuments.size > MAX_OPEN_DOCUMENTS) openDocuments.delete(openDocuments.keys().next().value!);
  watchWorkspace(document.workspace);
  if (isStale) announceDocument(document, content);
}

/** One watcher for the whole workspace: folders in it can be moved and deleted while it runs. */
function watchWorkspace(root: string): void {
  if (watched?.root === root) return;
  watched?.watcher.close();
  watched = undefined;
  try {
    const realRoot = fs.realpathSync.native(root);
    const watcher = fs.watch(root, { recursive: true, persistent: false }, (_event, filename) => {
      // Without a name, the system lost track of what changed.
      const changed = filename === null ? null : path.join(realRoot, filename.toString());
      for (const { key } of openDocuments.values()) {
        if (!changed || key === changed || key.startsWith(changed + path.sep)) scheduleCheck(key);
      }
    });
    watcher.on('error', error => {
      console.error('[canvas-watcher] Watching the workspace failed:', error);
      watcher.close();
      if (watched?.watcher === watcher) watched = undefined;
    });
    watched = { root, watcher };
  } catch (error) {
    console.error('[canvas-watcher] Unable to watch the workspace; canvases update when they are saved or reopened:', error);
  }
}

function scheduleCheck(key: string): void {
  clearTimeout(pendingChecks.get(key));
  pendingChecks.set(key, setTimeout(() => {
    pendingChecks.delete(key);
    void Promise.all([...openDocuments.values()].filter(open => open.key === key).map(checkDocument))
      .catch(error => {
        // The update would be missed otherwise, until the file changes again.
        if (/Storage busy/.test(String(error))) scheduleCheck(key);
        else console.error('[canvas-watcher] Could not check a canvas for changes:', error);
      });
  }, DEBOUNCE_MS));
}

async function checkDocument(open: OpenDocument): Promise<void> {
  const isOpen = () => openDocuments.get(open.documentId) === open;
  open.filePath = followMovedFile(open.workspace, open.filePath);
  open.key = fileKey(open.filePath);
  await withDocumentFile(open.filePath, async () => {
    if (!isOpen() || !fs.existsSync(open.filePath)) return;
    // Through storage, which waits for a pull that is replacing files right now.
    const content = await readDocument(open.filePath, open.workspace);
    if (!isOpen() || hashText(content) === open.seen) return;
    announceDocument(open, content);
    if (!open.spaceId) return;
    const { titleChanged, title } = await updateCanvasContent(open.spaceId, content);
    if (titleChanged) notifyAllWindows('space:title-updated', { spaceId: open.spaceId, title });
  });
}

/** Catch up with everything that changed at once, such as after a pull. */
export async function refreshOpenDocuments(): Promise<void> {
  const documents = [...openDocuments.values()];
  for (const open of documents) await checkDocument(open);
}

/** Stop before a workspace switch or shutdown. The result picks up again if that is cancelled. */
export function stopAllWatchers(): () => Promise<void> {
  const suspended = [...openDocuments];
  const root = watched?.root;
  watched?.watcher.close();
  watched = undefined;
  for (const timer of pendingChecks.values()) clearTimeout(timer);
  pendingChecks.clear();
  openDocuments.clear();
  return async () => {
    for (const [id, open] of suspended) openDocuments.set(id, open);
    if (root) watchWorkspace(root);
    await refreshOpenDocuments();
  };
}
