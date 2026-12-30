import { registerIpcHandler } from './registry';
import { shell } from 'electron';
import { getOpenWorkspace, getSpace, prepareSpaceFolder, saveAttachment, createPage, listPages } from '../storage';
import { scheduleAutoCommit, getDocumentHistory, getDocumentVersion, whyNoHistory } from '../workspace';
import { describeDocumentError, openDocument, readDocumentText, resolveDocument, restoreDocument, saveDocument } from '../services/canvas-editor-state';
import { parseSyntheticPageId } from '../services/comment-launch-target';
import { showFolder } from '../show-folder';
import { openFileInNewWindow, openLinkedFile, isWorkspaceMdFile } from '../window-manager';
import { readCanvasFile } from '../canvas/canvas-file-root';
import { resolveLinkTarget, type LinkTarget } from '../canvas/link-target';

/** Space lookup for the canvas file resolver, which stays database-agnostic. */
const spaceFolderLookup = async (spaceId: string): Promise<string | null> => (await getSpace(spaceId))?.folder ?? null;

const NO_WORKSPACE = 'No workspace is open.';

/** Decide what a link means, or null when there is no workspace to decide against. */
async function resolveLinkFor(documentId: string, url: string): Promise<LinkTarget | null> {
  if (!getOpenWorkspace()) return null;
  const baseDir = await resolveDocument(documentId).then(document => document.folder, () => null);
  return resolveLinkTarget(url, { baseDir, isWorkspaceMdFile });
}

async function readDocumentFor(documentId: string): Promise<{ content: string; error?: string }> {
  try {
    return { content: await openDocument(documentId) };
  } catch (error) {
    return { content: '', error: describeDocumentError(error, "This canvas couldn't be opened. Try again.") };
  }
}

/** A browser sends `null` for an argument it leaves out. */
const writeDocumentFor = (documentId: string, content: string, base?: string | null) =>
  saveDocument(documentId, content, base ?? undefined);

/** Nobody else is affected: other clients may still have the document open. */
async function closeDocumentFor(documentId: string, content: string | null, base?: string | null) {
  const result = content === null ? { success: true } : await writeDocumentFor(documentId, content, base);
  const workspace = getOpenWorkspace();
  if (result.success && workspace) scheduleAutoCommit(workspace);
  return result;
}

export function registerCanvasHandlers(): void {
  // Whether there is something to run. Pages and skills can't be run by themselves.
  registerIpcHandler('canvas:has-content', async (_event, documentId: string) => {
    if (parseSyntheticPageId(documentId) || documentId.startsWith('__skill__')) return { hasContent: false };
    try {
      return { hasContent: (await readDocumentText(documentId)).trim().length > 0 };
    } catch {
      return { hasContent: false };
    }
  });

  registerIpcHandler('canvas:read', (_event, documentId: string) => readDocumentFor(documentId));
  registerIpcHandler('canvas:write', (_event, documentId: string, content: string, base?: string) =>
    writeDocumentFor(documentId, content, base));
  registerIpcHandler('canvas:close', (_event, documentId: string, content: string | null, base?: string) =>
    closeDocumentFor(documentId, content, base));

  // ── Canvas file paste ─────────────────────────────────
  registerIpcHandler('canvas:paste-file', async (_event, documentId: string, filename: string, dataArray: number[]) => {
    try {
      const { workspace, folder } = await resolveDocument(documentId);
      if (!folder) return { error: "Files can't be added to a skill." };
      return await saveAttachment(workspace, folder, filename, Buffer.from(dataArray));
    } catch (error) {
      return { error: describeDocumentError(error, "This file couldn't be added. Try again.") };
    }
  });

  // ── Read file from space folder (for canvas storage) ──
  registerIpcHandler('canvas:read-file', async (_event, spaceId: string, relativePath: string) => {
    const workspace = getOpenWorkspace();
    if (!workspace) return { error: 'no_workspace' };

    // Pages and linked workspace files are canvases too, and their ids are
    // synthetic — looking them up as spaces is why their images never loaded.
    const page = parseSyntheticPageId(spaceId);
    const folder = await spaceFolderLookup(page?.realSpaceId ?? spaceId);
    const result = readCanvasFile(workspace, spaceId, relativePath, () => folder);
    if (!result) return { error: 'not_found' };

    // Return as array of bytes + mimeType so it can cross the IPC boundary
    return { data: Array.from(result.data), mimeType: result.mimeType };
  });

  // ── Open the document's folder in OS file manager ─────
  registerIpcHandler('canvas:open-folder', async (_event, documentId: string) => {
    const { folder } = await resolveDocument(documentId);
    return folder ? showFolder(folder) : {};
  });

  // ── Version history ─────────────────────────────────────
  registerIpcHandler('canvas:history', async (_event, documentId: string) => {
    try {
      const { workspace, filePath } = await resolveDocument(documentId);
      const commits = await getDocumentHistory(workspace, filePath);
      const unavailable = commits.length ? null : await whyNoHistory(workspace);
      return { commits, ...(unavailable ? { unavailable } : {}) };
    } catch (error) {
      return { commits: [], error: describeDocumentError(error, "The version history couldn't be read. Try again.") };
    }
  });

  registerIpcHandler('canvas:restore', (_event, documentId: string, sha: string) => restoreDocument(documentId, sha));

  registerIpcHandler('canvas:preview-version', async (_event, documentId: string, sha: string) => {
    try {
      const { workspace, filePath } = await resolveDocument(documentId);
      return { content: await getDocumentVersion(workspace, filePath, sha) };
    } catch (error) {
      return { content: '', error: describeDocumentError(error, "This version couldn't be read. Try again.") };
    }
  });

  // ── Child pages ──────────────────────────────────────────
  registerIpcHandler('canvas:create-page', async (_event, spaceId: string, pageName: string) => {
    const workspace = getOpenWorkspace();
    if (!workspace) return { success: false, page: '', error: NO_WORKSPACE };
    const folder = await prepareSpaceFolder(workspace, spaceId);
    if (!folder) return { success: false, page: '', error: 'This space was deleted.' };

    const result = await createPage(workspace, folder, pageName);
    if ('error' in result) return { success: false, page: '', error: result.error };
    scheduleAutoCommit(workspace);
    return { success: true, page: result.page };
  });

  registerIpcHandler('canvas:list-pages', async (_event, spaceId: string) => {
    const workspace = getOpenWorkspace();
    if (!workspace) return { pages: [], error: NO_WORKSPACE };
    const folder = await prepareSpaceFolder(workspace, spaceId);
    if (!folder) return { pages: [], error: 'This space was deleted.' };
    return { pages: await listPages(workspace, folder) };
  });

  // ── Open link from canvas ─────────────────────────────────
  // Resolves file paths relative to the current canvas context and opens
  // .md files under workspace in a new canvas window, or opens externally.
  registerIpcHandler('canvas:open-link', async (_event, spaceId: string, url: string) => {
    const target = (await resolveLinkFor(spaceId, url));
    if (!target) return { action: 'none' as const, error: 'no_workspace' };

    switch (target.kind) {
      case 'external':
        shell.openExternal(target.url);
        return { action: 'external' as const };
      case 'canvas':
        openFileInNewWindow(target.filePath);
        return { action: 'canvas' as const };
      case 'file':
        return { action: await openLinkedFile(target.filePath) ? 'external' as const : 'none' as const };
      default:
        return target.reason === 'invalid_url'
          ? { action: 'none' as const, error: 'invalid_url' }
          : { action: 'none' as const };
    }
  });

  // ── Decide what a link means, without acting on it ────
  //
  // The browser needs the same answer `canvas:open-link` acts on, but every
  // action above happens on the desktop machine — so it gets the decision and
  // applies it where it is: a new tab, or navigation within the page.
  registerIpcHandler('canvas:resolve-link', async (_event, spaceId: string, url: string) => {
    return (await resolveLinkFor(spaceId, url)) ?? { kind: 'none' as const, reason: 'no_workspace' as const };
  });

  // ── Rehydrate live comment-thread agents for a (re)mounted canvas ──
  // Returns the current state of every agent bound to a comment thread in this
  // space so the renderer can restore presence cursors, thread status, and
  // pending interactions after navigation, a pop-out, or an app restart.
  registerIpcHandler('canvas:get-agent-state', async (_event, spaceId: string) => {
    const { getCanvasAgentState } = await import('../agent-service');
    return (await getCanvasAgentState(spaceId));
  });
}
