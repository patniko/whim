import type { BrowserWindow, WebContents } from 'electron';

const ready = new WeakSet<WebContents>();
const actions = new WeakMap<WebContents, () => void>();

/** Whether the window's page is running and listening for messages. */
export function isRendererReady(win: BrowserWindow): boolean {
  return ready.has(win.webContents);
}

/** Follow whether a window's page is ready. `onReady` runs each time it is, including after a reload. */
export function trackRenderer(win: BrowserWindow, onReady?: () => void): void {
  const { webContents } = win;
  if (onReady) actions.set(webContents, onReady);
  webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) ready.delete(webContents);
  });
  webContents.on('render-process-gone', () => ready.delete(webContents));
}

/** The page announced itself with `window:renderer-ready`. */
export function markRendererReady(webContents: WebContents): void {
  ready.add(webContents);
  actions.get(webContents)?.();
}
