import { app, BrowserWindow, screen, shell, type Rectangle, type WebContents } from 'electron';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { autoHideHold } from './auto-hide';
import { getConfigValue, setConfigValue, type SnapPosition } from './config';
import { askUser } from './ipc/dialog-utils';
import { callRegisteredHandler, registerIpcHandler, registerMessage } from './ipc/registry';
import { flushEditors, quit } from './lifecycle';
import { isPathInside } from './path-inside';
import { isRendererReady, markRendererReady, trackRenderer } from './renderer-ready';
import { getSpace } from './storage';
import type { IpcEventChannel, IpcEvents, SettingsTarget, WindowToggleSource } from '../shared/ipc-contract';
import type { CanvasTarget } from '../shared/types';

const APP_PAGE = 'copilot-whim://app/renderer/index.html';

// ── Geometry ─────────────────────────────────────────────
const PANEL_WIDTH = 420;
const PANEL_HEIGHT = 520;
const PANEL_MIN_WIDTH = 320;
const SNAP_MARGIN = 12;
const CANVAS_WIDTH = 780;
const CANVAS_HEIGHT = 700;
const SETTINGS_WIDTH = 900;
const SETTINGS_HEIGHT = 680;

/** How long a page may take to slide out before its window is hidden anyway. */
const HIDE_LIMIT_MS = 400;
/** How long a saved canvas may take to let go of its document before its window is closed anyway. */
const CLOSE_LIMIT_MS = 5_000;
/** A page that crashes again this soon would only crash after another reload. */
const CRASH_LOOP_MS = 30_000;

let preloadPath = '';

function windowIcon(): { icon?: string } {
  if (process.platform === 'darwin') return {};
  const name = process.platform === 'win32' ? 'icon.ico' : 'copilot.png';
  return {
    icon: app.isPackaged
      ? path.join(process.resourcesPath, 'assets', name)
      : path.join(__dirname, '..', '..', 'src', 'assets', name),
  };
}

function pageOptions(): Electron.WebPreferences {
  return { preload: preloadPath, contextIsolation: true, nodeIntegration: false };
}

function cursorWorkArea(): Rectangle {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
}

function centeredInWorkArea(width: number, height: number): Rectangle {
  const area = cursorWorkArea();
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  };
}

/** Every open window that shows whim's own pages. */
function whimWindows(): BrowserWindow[] {
  return [mainWindow, settingsWindow, ...[...canvases.values()].map(canvas => canvas.win)]
    .filter((win): win is BrowserWindow => !!win && !win.isDestroyed());
}

function broadcast<C extends IpcEventChannel>(
  channel: C, ...args: IpcEvents[C] extends void ? [] : [payload: IpcEvents[C]]
): void {
  for (const win of whimWindows()) win.webContents.send(channel, ...args);
}

/** A page that crashed stays blank until it is loaded again. */
function reloadAfterCrash(win: BrowserWindow, onCrash: () => void = () => {}): void {
  let lastCrash = 0;
  win.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    if (reason === 'clean-exit' || win.isDestroyed()) return;
    console.error(`[windows] A page stopped (${reason}, exit code ${exitCode})`);
    onCrash();
    const repeated = Date.now() - lastCrash < CRASH_LOOP_MS;
    lastCrash = Date.now();
    if (!repeated) {
      win.webContents.reload();
      return;
    }
    win.destroy(); // Opening it again starts afresh.
    void askUser(null, {
      message: 'A whim window keeps crashing',
      detail: 'Restarting whim usually fixes this. Everything you saved is safe.',
      buttons: ['Restart whim', 'Not now'],
      dismiss: 1,
    }).then(choice => { if (choice === 0) void quit(true); });
  });
}

// ── Panel ────────────────────────────────────────────────

let mainWindow: BrowserWindow | null = null;
/** What to show once the panel's page can take it. */
let showRequest: { source: WindowToggleSource; agentId?: string } | null = null;
let onShown: () => void = () => {};
/** Whether the current panel window has been positioned yet. */
let panelPlaced = false;
// True while we are programmatically changing the panel's bounds. Used to
// distinguish our own setBounds() calls from genuine user drag-resize/move so
// that the resize-persist and snap-on-move handlers ignore the former. Without
// this, transparent+resizable+frameless windows on Windows creep a few px on
// every setBounds, and the move/resize listeners feed that back into another
// setBounds — an endless slow-growth loop.
let programmaticBounds = false;
let programmaticBoundsTimer: ReturnType<typeof setTimeout> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
/** Showing or moving the window can blur it for a moment. */
let ignoreBlurUntil = 0;

function panelStaysOnTop(): boolean {
  return getConfigValue('pinned') || getConfigValue('autoHideSidePane');
}

function panelHidesOnBlur(): boolean {
  return getConfigValue('autoHideSidePane') && !getConfigValue('pinned') && !autoHideHold.active;
}

function panelSide(): 'left' | 'right' {
  return (getConfigValue('snapPosition') || 'bottom-right').includes('left') ? 'left' : 'right';
}

function cancelHide(): void {
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = null;
}

/** The panel's place along one edge of a display, at the user's width if that fits. */
function dockedBounds(area: Rectangle, side: 'left' | 'right'): Rectangle {
  const width = Math.min(getConfigValue('windowWidth') || PANEL_WIDTH, area.width - SNAP_MARGIN * 2);
  return {
    x: side === 'left' ? area.x + SNAP_MARGIN : area.x + area.width - width - SNAP_MARGIN,
    y: area.y + SNAP_MARGIN,
    width,
    height: area.height - SNAP_MARGIN * 2,
  };
}

/** Bounds that fit on the nearest display, which may have changed since they were set. */
function onScreen(bounds: Rectangle): Rectangle {
  const area = screen.getDisplayMatching(bounds).workArea;
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
    width,
    height,
  };
}

/**
 * Move the panel without triggering the Windows transparent-window growth bug
 * or the snap/resize-persist feedback loops.
 *
 * On Windows a frameless + transparent + resizable BrowserWindow grows a few
 * pixels on every setBounds() because Chromium miscalculates the non-client
 * (DWM) area. To neutralise it we temporarily make the window non-resizable
 * around the setBounds, then force the exact pixel size with setSize, then
 * restore resizability so the user can still drag-resize.
 */
function setPanelBounds(win: BrowserWindow, bounds: Rectangle): void {
  programmaticBounds = true;
  if (process.platform === 'win32') {
    const wasResizable = win.isResizable();
    if (wasResizable) win.setResizable(false);
    win.setBounds(bounds);
    win.setSize(bounds.width, bounds.height);
    if (wasResizable) win.setResizable(true);
  } else {
    win.setBounds(bounds);
  }

  // The move and resize events this causes can arrive slightly later.
  if (programmaticBoundsTimer) clearTimeout(programmaticBoundsTimer);
  programmaticBoundsTimer = setTimeout(() => {
    programmaticBounds = false;
    programmaticBoundsTimer = null;
  }, 200);
}

/** Put the panel where it belongs. A pinned one stays where the user left it. */
function placePanel(win: BrowserWindow): void {
  if (panelPlaced && getConfigValue('pinned')) setPanelBounds(win, onScreen(win.getBounds()));
  else setPanelBounds(win, dockedBounds(cursorWorkArea(), panelSide()));
  panelPlaced = true;
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

/** Create the panel. It appears once its page is ready. `onShown` runs each time the user brings it back after that. */
export function createMainWindow(options: { preloadPath: string; onShown?: () => void }): BrowserWindow {
  preloadPath = options.preloadPath;
  if (options.onShown) onShown = options.onShown;
  showRequest ??= { source: 'startup' };
  panelPlaced = false;

  const win = new BrowserWindow({
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
    minWidth: PANEL_MIN_WIDTH,
    show: false,
    frame: false,
    resizable: true,
    alwaysOnTop: panelStaysOnTop(),
    transparent: true,
    vibrancy: 'under-window',
    visualEffectState: 'active',
    ...windowIcon(),
    webPreferences: pageOptions(),
  });
  mainWindow = win;

  // A real origin rather than file://, which the microphone API requires.
  void win.loadURL(APP_PAGE);
  hideOnBlur(win);
  rememberWidth(win);
  snapAfterDrag(win);
  openLinksOutside(win);
  reloadAfterCrash(win);
  trackRenderer(win, () => {
    // The page starts slid out of view, so a reload has to bring it back in.
    if (showRequest || win.isVisible()) present(win, true);
  });
  // Closing the panel puts it away. whim runs from the tray until it's quit.
  win.on('close', event => {
    if (!isRendererReady(win)) return;
    event.preventDefault();
    slideOut(win, 'other');
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  // Windows is signing out or shutting down, and will end whim without asking
  // it to quit. This is the last chance to save.
  win.on('query-session-end', () => {
    flushEditors('quit').then(release => release(), error => console.error('[windows] Could not save before sign-out:', error));
  });
  return win;
}

/**
 * Bring the panel to the user, creating it again if it's gone, and open a
 * worker's chat in it if one is named.
 */
export function showMainWindow({ agentId }: { agentId?: string } = {}): void {
  showPanel('other', agentId);
}

function showPanel(source: WindowToggleSource, agentId = showRequest?.agentId): void {
  // Startup hasn't got to the panel yet. It will show it anyway.
  if (!preloadPath) return;
  showRequest = { source, agentId };
  const win = mainWindow ?? createMainWindow({ preloadPath });
  if (isRendererReady(win)) present(win, false);
}

function present(win: BrowserWindow, pageIsNew: boolean): void {
  const { source, agentId } = showRequest ?? { source: 'other' as const };
  showRequest = null;
  // The page may be sliding out at this moment, and would then hide itself.
  const slidingOut = hideTimer !== null;
  cancelHide();
  const wasHidden = !win.isVisible();
  if (win.isMinimized()) win.restore();
  if (wasHidden) {
    placePanel(win);
    ignoreBlurUntil = Date.now() + 300;
    win.show();
  }
  win.focus();
  if (wasHidden || slidingOut || pageIsNew || agentId) {
    win.webContents.send('window:shown', { side: panelSide(), source });
  }
  if (agentId) win.webContents.send('main-window:open-agent-chat', { agentId });
  if (wasHidden && source !== 'startup') onShown();
}

/**
 * The global shortcut and the tray icon: put the panel away if it's in front,
 * or bring it forward. `source` lets the quick-start tour tell the two apart.
 */
export function toggleWindow(source: WindowToggleSource = 'other'): void {
  const win = mainWindow;
  const inFront = win && win.isVisible() && !win.isMinimized()
    && (getConfigValue('autoHideSidePane') || win.isFocused());
  if (inFront) slideOut(win, source);
  else showPanel(source);
}

function slideOut(win: BrowserWindow, source: WindowToggleSource): void {
  win.webContents.send('window:toggle', { source });
  hideIfUnanswered(win);
}

/** The page hides its window once it has slid out. This covers one that can't. */
function hideIfUnanswered(win: BrowserWindow): void {
  cancelHide();
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (!win.isDestroyed()) win.hide();
  }, HIDE_LIMIT_MS);
}

/** Clicking away hides the panel, unless the page answers that it wants to stay. */
function hideOnBlur(win: BrowserWindow): void {
  win.on('blur', () => {
    if (!panelHidesOnBlur() || Date.now() < ignoreBlurUntil) return;
    win.webContents.send('window:request-hide');
    hideIfUnanswered(win);
  });
  win.on('focus', cancelHide);
}

/** Persist the user's preferred width when they resize the panel. */
function rememberWidth(win: BrowserWindow): void {
  let debounce: ReturnType<typeof setTimeout> | null = null;
  win.on('resize', () => {
    if (programmaticBounds) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      if (!win.isDestroyed()) setConfigValue('windowWidth', win.getBounds().width);
    }, 300);
  });
}

/** Snap the panel to the nearest edge once a drag ends. */
function snapAfterDrag(win: BrowserWindow): void {
  let debounce: ReturnType<typeof setTimeout> | null = null;
  win.on('move', () => {
    if (programmaticBounds) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      // A pinned panel stays wherever it is dropped.
      if (win.isDestroyed() || getConfigValue('pinned')) return;
      const { width, height, ...position } = win.getBounds();
      const slot = nearestSlot({ ...position, width, height });
      if (!slot) return;
      setPanelBounds(win, { ...slotPosition(slot, width, height), width, height });
      setConfigValue('snapPosition', slot);
    }, 500);
  });
}

function slotPosition(slot: SnapPosition, width: number, height: number): { x: number; y: number } {
  const area = cursorWorkArea();
  const top = area.y + SNAP_MARGIN;
  const middle = Math.round(area.y + (area.height - height) / 2);
  const bottom = area.y + area.height - height - SNAP_MARGIN;
  return {
    x: slot.includes('left') ? area.x + SNAP_MARGIN : area.x + area.width - width - SNAP_MARGIN,
    y: slot.includes('top') ? top : slot.includes('center') ? middle : bottom,
  };
}

/** The snap slot nearest to `bounds`, or null when they aren't close to an edge. */
function nearestSlot(bounds: Rectangle): SnapPosition | null {
  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  const area = screen.getDisplayNearestPoint({ x: Math.round(centerX), y: Math.round(centerY) }).workArea;

  const threshold = 80;
  const nearLeft = bounds.x - area.x < threshold;
  const nearRight = area.x + area.width - (bounds.x + bounds.width) < threshold;
  const nearTop = bounds.y - area.y < threshold;
  const nearBottom = area.y + area.height - (bounds.y + bounds.height) < threshold;
  if (!nearLeft && !nearRight && !nearTop && !nearBottom) return null;

  const side = nearLeft ? 'left' : nearRight ? 'right' : centerX < area.x + area.width / 2 ? 'left' : 'right';
  const onSide = nearLeft || nearRight;
  const isMiddle = Math.abs(centerY - (area.y + area.height / 2)) < area.height * 0.2;
  if (onSide && (isMiddle || (!nearTop && !nearBottom))) return `${side}-center`;
  return nearTop ? `top-${side}` : `bottom-${side}`;
}

/** Apply a change to the pin or to the auto-hide setting. */
function applyPanelPolicy(): void {
  cancelHide();
  mainWindow?.setAlwaysOnTop(panelStaysOnTop());
}

/** Called when the autoHideSidePane setting changes at runtime. */
export function onAutoHideSidePaneChanged(): void {
  applyPanelPolicy();
}

function setPinned(pinned: boolean): void {
  setConfigValue('pinned', pinned);
  applyPanelPolicy();
  if (!pinned && mainWindow) {
    // Return to the edge it was closest to, on the display it was on.
    ignoreBlurUntil = Date.now() + 500;
    const bounds = mainWindow.getBounds();
    const center = { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
    const area = screen.getDisplayNearestPoint(center).workArea;
    const side = center.x < area.x + area.width / 2 ? 'left' : 'right';
    setConfigValue('snapPosition', `top-${side}`);
    setPanelBounds(mainWindow, dockedBounds(area, side));
  }
  broadcast('window:pinned-changed', pinned);
}

// ── Canvas windows ───────────────────────────────────────

interface Canvas {
  win: BrowserWindow;
  target: CanvasTarget;
  /** Kept above other windows. Its document stays put: anything else opens elsewhere. */
  pinned: boolean;
  closing: boolean;
}

const canvases = new Map<number, Canvas>();
/** The window a click in the panel reuses. */
let lastCanvas: Canvas | null = null;
const canvasChanges = new EventEmitter();

function canvasesChanged(): void {
  canvasChanges.emit('change');
}

/** Name the window for the taskbar and window switchers. */
function titleChanged({ win, target }: Canvas): void {
  void canvasLabel(target).then(label => {
    if (!win.isDestroyed()) win.setTitle(label);
  });
  canvasesChanged();
}

/** Subscribe to canvases opening, closing or changing their title. Returns an unsubscribe function. */
export function onCanvasWindowsChanged(cb: () => void): () => void {
  canvasChanges.on('change', cb);
  return () => { canvasChanges.off('change', cb); };
}

function canvasOf(sender: WebContents | undefined): Canvas | null {
  return [...canvases.values()].find(({ win }) => win.webContents === sender) ?? null;
}

/** The id the canvas commands use for a document. */
function documentId(target: CanvasTarget): string {
  switch (target.kind) {
    case 'space': return target.id;
    case 'skill': return `__skill__${target.id}`;
    case 'page': return `__page__${target.spaceId}/${encodeURIComponent(target.page)}`;
    case 'file': return `__file__${encodeURIComponent(target.filePath)}`;
  }
}

/** Let go of a document whose page can't do it itself. */
function releaseDocument({ target }: Canvas): void {
  void callRegisteredHandler('canvas:close', [documentId(target), null]).catch(error => {
    console.warn('[windows] Could not release a canvas:', error);
  });
}

async function canvasLabel(target: CanvasTarget): Promise<string> {
  if (target.title?.trim()) return target.title.trim();
  if (target.kind === 'space') {
    try {
      const space = await getSpace(target.id);
      if (space?.description?.trim()) return space.description.trim();
    } catch { /* the workspace may be closed */ }
  }
  return 'Canvas';
}

/** Visible canvas windows, with a label for each. Used by the tray. */
export async function getOpenCanvases(): Promise<{ winId: number; label: string }[]> {
  return Promise.all([...canvases]
    .filter(([, { win }]) => win.isVisible())
    .map(async ([winId, { target }]) => ({ winId, label: await canvasLabel(target) })));
}

export function focusCanvasWindow(winId: number): void {
  const canvas = canvases.get(winId);
  if (canvas) reveal(canvas);
}

function reveal({ win }: Canvas): void {
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

/**
 * Show a document. One that is already open is brought forward. Otherwise it
 * replaces what `reuse` is showing, or gets a window of its own.
 */
export function openCanvas(target: CanvasTarget, reuse: Canvas | null = null): void {
  const id = documentId(target);
  const open = [...canvases.values()].find(canvas => !canvas.closing && documentId(canvas.target) === id);
  if (open) {
    reveal(open);
    return;
  }
  const isMain = target.kind === 'space' || target.kind === 'skill';
  if (reuse && !reuse.pinned && !reuse.closing) {
    reuse.target = target;
    if (isRendererReady(reuse.win)) loadTarget(reuse);
    if (isMain) lastCanvas = reuse;
    return;
  }
  const canvas = createCanvas(target);
  if (isMain) lastCanvas = canvas;
}

function loadTarget(canvas: Canvas): void {
  canvas.win.webContents.send('canvas-window:load-target', canvas.target);
  reveal(canvas);
  titleChanged(canvas);
}

function createCanvas(target: CanvasTarget): Canvas {
  const win = new BrowserWindow({
    ...centeredInWorkArea(CANVAS_WIDTH, CANVAS_HEIGHT),
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 20 },
    vibrancy: 'under-window',
    visualEffectState: 'active',
    ...windowIcon(),
    webPreferences: pageOptions(),
  });
  const { id } = win;
  const canvas: Canvas = { win, target, pinned: false, closing: false };
  canvases.set(id, canvas);

  void win.loadURL(`${APP_PAGE}?mode=canvas`);
  openLinksOutside(win);
  reloadAfterCrash(win, () => releaseDocument(canvas));
  trackRenderer(win, () => loadTarget(canvas));
  win.on('show', canvasesChanged);
  win.on('hide', canvasesChanged);
  win.on('close', event => {
    // A page that crashed or never loaded has nothing to save.
    if (!isRendererReady(win)) return;
    event.preventDefault();
    void closeCanvas(canvas);
  });
  win.on('closed', () => {
    canvases.delete(id);
    if (lastCanvas === canvas) lastCanvas = null;
    mainWindow?.webContents.send('canvas-window:closed');
    canvasesChanged();
  });
  return canvas;
}

/** Save a canvas, then have its page let go of the document and close the window. */
async function closeCanvas(canvas: Canvas): Promise<void> {
  if (canvas.closing) return;
  canvas.closing = true;
  const { win } = canvas;
  try {
    await flushEditors('quit', [win]);
  } catch (error) {
    const choice = await askUser(win, {
      message: "This canvas isn't saved",
      detail: `${(error as Error).message}\n\nIf you close it now, your latest changes are lost.`,
      buttons: ['Keep open', 'Close without saving'],
    });
    if (choice === 0) canvas.closing = false;
    else abandonCanvas(canvas);
    return;
  }
  if (win.isDestroyed()) return;
  // Answered with `canvas-window:hide-ready`.
  win.webContents.send('canvas-window:request-hide');
  setTimeout(() => abandonCanvas(canvas), CLOSE_LIMIT_MS);
}

function abandonCanvas(canvas: Canvas): void {
  if (canvas.win.isDestroyed()) return;
  releaseDocument(canvas);
  canvas.win.destroy();
}

function finishClosing(canvas: Canvas): void {
  const hadFocus = canvas.win.isFocused();
  canvas.win.destroy();
  // Windows doesn't reliably give the focus back to the panel, which would
  // look ready to type in while the keys go nowhere.
  if (hadFocus && mainWindow?.isVisible()) mainWindow.focus();
}

// ── Settings window ──────────────────────────────────────

let settingsWindow: BrowserWindow | null = null;
let settingsTarget: SettingsTarget = {};

/** Show Settings, optionally at one tab or agent. */
export function openSettingsWindow(target: SettingsTarget = {}): void {
  settingsTarget = target;
  if (!settingsWindow) {
    settingsWindow = createSettingsWindow();
    return;
  }
  if (settingsWindow.isMinimized()) settingsWindow.restore();
  settingsWindow.show();
  settingsWindow.focus();
  // It was hidden rather than closed, so what it shows may be out of date.
  if (isRendererReady(settingsWindow)) refreshSettings(settingsWindow);
}

function refreshSettings(win: BrowserWindow): void {
  win.webContents.send('settings-window:refresh', settingsTarget);
}

function createSettingsWindow(): BrowserWindow {
  const win = new BrowserWindow({
    ...centeredInWorkArea(SETTINGS_WIDTH, SETTINGS_HEIGHT),
    show: false,
    // Settings opens from the panel, which may itself be above other windows.
    alwaysOnTop: true,
    title: 'Settings',
    // macOS: hidden inset title bar; Windows/Linux: frameless
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 20 } }
      : { frame: false }),
    vibrancy: 'under-window',
    visualEffectState: 'active',
    ...windowIcon(),
    webPreferences: pageOptions(),
  });

  void win.loadURL(`${APP_PAGE}?mode=settings`);
  openLinksOutside(win);
  reloadAfterCrash(win);
  trackRenderer(win, () => refreshSettings(win));
  win.once('ready-to-show', () => win.show());
  // Hide instead of close so the next open is instant.
  win.on('close', event => {
    if (!isRendererReady(win)) return;
    event.preventDefault();
    void closeSettings(win);
  });
  win.on('closed', () => {
    if (settingsWindow === win) settingsWindow = null;
  });
  return win;
}

async function closeSettings(win: BrowserWindow): Promise<void> {
  try {
    const release = await flushEditors('quit', [win]);
    if (!win.isDestroyed()) win.hide();
    release();
  } catch (error) {
    const choice = await askUser(win, {
      message: "Some settings aren't saved",
      detail: (error as Error).message,
      buttons: ['Keep editing', 'Discard changes'],
    });
    if (choice === 1 && !win.isDestroyed()) win.destroy();
  }
}

/** Close the windows that show the workspace that was just replaced. Everything in them is saved. */
export function closeWorkspaceWindows(): void {
  settingsWindow?.destroy();
  for (const { win } of canvases.values()) win.destroy();
}

/**
 * Tell every window that the shortcuts changed. Each keeps a copy for its own
 * key handling, which would otherwise go stale until the app restarts.
 */
export function broadcastHotkeysChanged(): void {
  broadcast('hotkeys:changed');
}

// ── Links ────────────────────────────────────────────────

/** A link never replaces one of whim's own pages: it opens where it belongs. */
function openLinksOutside(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    openLink(win, url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', event => {
    if (event.url === win.webContents.getURL()) return;
    event.preventDefault();
    openLink(win, event.url);
  });
}

function openLink(from: BrowserWindow, url: string): void {
  try {
    const { protocol, host, pathname } = new URL(url);
    if (protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:') {
      void shell.openExternal(url);
    } else if (protocol === 'file:') {
      void openLinkedFile(fileURLToPath(url));
    } else if (protocol === 'whim:') {
      const [id, ...rest] = pathname.slice(1).split('/').map(decodeURIComponent);
      if (host === 'space' && id) {
        openCanvas({ kind: 'space', id, title: '' }, canvasOf(from.webContents) ?? lastCanvas);
      } else if (host === 'page' && id && rest.length) {
        const page = rest.join('/');
        openCanvas({ kind: 'page', spaceId: id, page, title: page });
      }
    }
  } catch (error) {
    console.warn('[windows] Ignored a link that could not be read:', error);
  }
}

/**
 * What a link may open directly. Anything else could be a program or script,
 * and the link may come from an agent, so it's only shown in its folder.
 */
const DOCUMENTS = new Set([
  '.md', '.txt', '.csv', '.json', '.yaml', '.yml', '.log', '.pdf', '.docx', '.xlsx', '.pptx', '.html',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
]);

/** Open the file behind a link, as far as that is safe. Resolves false when nothing could be opened. */
export async function openLinkedFile(filePath: string): Promise<boolean> {
  const workspace = getConfigValue('workspace');
  // Even looking for a file on another computer sends that computer the user's
  // Windows sign-in, so a link reaches one only if the workspace is there.
  if (filePath.startsWith('\\\\') && !(workspace && isPathInside(workspace, filePath))) return false;
  if (!fs.existsSync(filePath)) return false;
  if (isWorkspaceMdFile(filePath)) openFileInNewWindow(filePath);
  else if (DOCUMENTS.has(path.extname(filePath).toLowerCase())) return !await shell.openPath(filePath);
  else shell.showItemInFolder(filePath);
  return true;
}

/** Check if a file path is a .md file that lives inside the workspace root. */
export function isWorkspaceMdFile(filePath: string): boolean {
  const workspace = getConfigValue('workspace');
  if (!workspace || path.extname(filePath).toLowerCase() !== '.md') return false;
  try {
    return isPathInside(fs.realpathSync(workspace), fs.realpathSync(filePath));
  } catch {
    return false; // It doesn't exist.
  }
}

/** Open a workspace .md file in its own canvas window. */
export function openFileInNewWindow(filePath: string): void {
  openCanvas({ kind: 'file', filePath, title: path.basename(filePath, path.extname(filePath)) });
}

// ── IPC ──────────────────────────────────────────────────

export function registerWindowIpcHandlers(): void {
  registerMessage('window:renderer-ready', event => markRendererReady(event.sender));

  registerMessage('window:hide', () => {
    cancelHide();
    mainWindow?.hide();
  });
  registerMessage('window:keep-open', cancelHide);
  registerIpcHandler('window:get-pinned', () => getConfigValue('pinned'));
  registerMessage('window:set-pinned', (_event, pinned) => setPinned(pinned));

  // Scheduled results emit this themselves, without a sender.
  registerMessage('canvas-window:open', (event, target) => {
    openCanvas(target, canvasOf(event?.sender) ?? lastCanvas);
  });
  registerMessage('canvas-window:open-new', (_event, target) => openCanvas(target));
  registerMessage('canvas-window:open-page', (_event, target) => openCanvas(target));
  registerMessage('canvas-window:hide-ready', event => {
    const canvas = canvasOf(event.sender);
    if (canvas) finishClosing(canvas);
  });
  registerMessage('canvas-window:update-title', (event, title) => {
    const canvas = canvasOf(event.sender);
    if (!canvas) return;
    canvas.target = { ...canvas.target, title };
    titleChanged(canvas);
  });
  registerMessage('canvas-window:set-always-on-top', (event, pinned) => {
    const canvas = canvasOf(event.sender);
    if (!canvas) return;
    canvas.pinned = pinned;
    canvas.win.setAlwaysOnTop(pinned);
  });
  registerIpcHandler('canvas-window:get-always-on-top', event => canvasOf(event.sender)?.pinned ?? false);
  registerMessage('canvas-window:theme-changed', (_event, theme) => {
    broadcast('canvas-window:theme-changed', theme);
  });

  registerMessage('settings-window:open', (_event, target) => openSettingsWindow(target));
}
