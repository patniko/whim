import type { CanvasTarget } from '../../shared/types';
import type { WhimAPI } from '../../shared/whim-api';
import { whimLink } from '../document-session';
import { isWebRemote } from '../transport-mode';

declare const whimAPI: WhimAPI;

type Notify = (message: string) => void;

/** Present where the canvas shares its window with the rest of the app, as in a browser. */
const openInline = () => (globalThis as { openCanvasTarget?: (target: CanvasTarget) => void }).openCanvasTarget;

/**
 * Route a whim:// resource click.
 *
 * On the desktop each of these opens a window, requested with a
 * fire-and-forget send. A browser has no second window, and the web transport
 * drops those sends — so every link in a document was dead over the web
 * remote. Where the canvas is drawn inline, `openCanvasTarget` navigates this
 * window instead; the window openers remain the desktop path.
 *
 * `notify` reports what could not be done. Silence is the failure mode this
 * whole function exists to avoid: the user clicked a link that plainly refers
 * to something, and deserves to know it is not reachable from here.
 */
export function openWhimResource(url: string, notify?: Notify): void {
  if (url.startsWith('whim://space/')) {
    const id = url.slice('whim://space/'.length);
    if (!id) return;
    (openInline() ?? whimAPI.openCanvasWindow)({ kind: 'space', id, title: '' });
    return;
  }
  if (url.startsWith('whim://artifact/')) {
    const parts = url.slice('whim://artifact/'.length).split('/');
    if (parts.length >= 2) {
      try {
        const spaceId = decodeURIComponent(parts[0]);
        const artifactId = decodeURIComponent(parts.slice(1).join('/'));
        if (spaceId && artifactId) {
          // Reports are agent-authored HTML served from a private Electron
          // scheme that deliberately never leaves the desktop app, so there is
          // nothing to route to here — say so rather than doing nothing.
          void whimAPI.openCanvasArtifact(spaceId, artifactId).catch(() => {
            notify?.('Reports open in the desktop app.');
          });
        }
      } catch { /* a malformed link opens nothing rather than throwing */ }
    }
    return;
  }
  if (url.startsWith('whim://page/')) {
    const parts = decodeURIComponent(url.slice('whim://page/'.length)).split('/');
    if (parts.length >= 2) {
      const [spaceId, ...rest] = parts;
      const page = rest.join('/');
      (openInline() ?? whimAPI.openPageWindow)({ kind: 'page', spaceId, page, title: page });
    }
  }
}

/**
 * Open a link from a document. `whim://` navigates within whim; everything else
 * is resolved against the workspace and then applied here — because what a link
 * means is a shared question, but opening it is not: the desktop has a shell and
 * a file manager, and a browser has a new tab.
 */
export async function followLink(documentId: string, url: string, notify: Notify): Promise<void> {
  try {
    url = whimLink(documentId, url);
    if (url.startsWith('whim://')) {
      openWhimResource(url, notify);
      return;
    }
    if (!isWebRemote()) {
      const { action, error } = await whimAPI.openLink(documentId, url);
      if (action === 'none' || error) notify('That link doesn’t lead to anything whim can open.');
      return;
    }
    const target = await whimAPI.resolveLink(documentId, url);
    if (target.kind === 'external') {
      // `noopener` keeps the opened page from reaching back through
      // `window.opener` into a tab holding this session.
      window.open(target.url, '_blank', 'noopener,noreferrer');
    } else if (target.kind === 'canvas') {
      const title = target.filePath.split(/[\\/]/).pop() ?? target.filePath;
      openInline()?.({ kind: 'file', filePath: target.filePath, title });
    } else if (target.kind === 'file') {
      // The file is on the machine running whim, not the one holding this
      // tab, so there is nowhere here to open it.
      notify('That file opens in the desktop app.');
    } else {
      notify('That link doesn’t lead to anything whim can open.');
    }
  } catch {
    notify('Couldn’t open that link.');
  }
}
