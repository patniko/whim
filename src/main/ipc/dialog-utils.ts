import * as path from 'path';
import { app, BrowserWindow, dialog, screen } from 'electron';
import { autoHideHold } from '../auto-hide';

/** Approximate size of the macOS open panel, used to center the anchor. */
const SHEET_WIDTH = 760;
const SHEET_HEIGHT = 500;

/**
 * Build a throwaway, invisible parent window positioned so a macOS sheet
 * attached to it lands centered over `win`, clamped to that display's work
 * area. Without a `win` it's centered on the display in use.
 *
 * Why this exists: on macOS a dialog with a parent renders as a document-modal
 * sheet centered on the parent's top edge. whim's main window is a narrow
 * full-height strip snapped to a screen edge, so a sheet anchored to it spills
 * off-screen. Anchoring to a correctly-placed invisible window instead gives
 * the sheet a sane position without moving the real window.
 */
function createSheetAnchor(win: BrowserWindow | null): BrowserWindow | null {
  try {
    const winBounds = win?.getBounds() ?? screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const area = screen.getDisplayMatching(winBounds).workArea;

    const centerX = winBounds.x + winBounds.width / 2;
    const centerY = winBounds.y + winBounds.height / 2;

    const width = Math.min(SHEET_WIDTH, area.width);
    const height = Math.min(SHEET_HEIGHT, area.height);

    const clamp = (value: number, min: number, max: number): number =>
      Math.round(Math.max(min, Math.min(value, max)));

    const x = clamp(centerX - width / 2, area.x, area.x + area.width - width);
    // The sheet drops from the anchor's top edge, so place that edge where the
    // top of the sheet should sit.
    const y = clamp(centerY - height / 2, area.y, area.y + area.height - height);

    const anchor = new BrowserWindow({
      x,
      y,
      width,
      height,
      show: false,
      frame: false,
      transparent: true,
      // Without an explicit fully-transparent background the anchor paints as an
      // opaque rounded rectangle behind the sheet, which is exactly what users see
      // as a "weird modal" behind the folder picker.
      backgroundColor: '#00000000',
      roundedCorners: false,
      hasShadow: false,
      skipTaskbar: true,
      // Deliberately focusable: AppKit expects a sheet's parent to be able to
      // become the key window, otherwise the panel can't take keyboard input.
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      acceptFirstMouse: false,
      alwaysOnTop: win?.isAlwaysOnTop() ?? true,
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    });
    anchor.setIgnoreMouseEvents(true);
    // Give the window a transparent document so it never paints a default surface.
    void anchor.loadURL('data:text/html,%3Cbody%20style%3D%22background%3Atransparent%22%3E');
    anchor.showInactive();
    return anchor;
  } catch {
    return null;
  }
}

/**
 * Show a native dialog over `win` and hand the focus back afterwards.
 *
 * macOS gets an invisible anchor window (see {@link createSheetAnchor}) so the
 * sheet appears centered on the whim window instead of hanging off the edge of
 * the screen. It also keeps whim running, since macOS stops the whole app for a
 * dialog that has no parent. Other platforms center the dialog over the parent
 * natively, so they just use the real window.
 */
async function present<T>(
  win: BrowserWindow | null,
  show: (parent: BrowserWindow | null) => Promise<T>,
): Promise<T> {
  const owner = win && !win.isDestroyed() ? win : null;
  const isMac = process.platform === 'darwin';
  const anchor = isMac ? createSheetAnchor(owner) : null;
  const releaseAutoHide = autoHideHold.take();
  try {
    return await show(isMac ? anchor : owner?.isVisible() ? owner : null);
  } finally {
    try {
      anchor?.destroy();
    } catch {
      // best-effort teardown
    }
    // Without this the panel stays open but unfocused, and clicking away from
    // it no longer hides it.
    if (owner && !owner.isDestroyed() && owner.isVisible()) owner.focus();
    releaseAutoHide();
  }
}

/** Electron opens every dialog in Downloads unless it is given a folder. */
let lastDirectory: string | undefined;

/** Show a native open dialog over `win`, starting where the user last chose something. */
export async function showOpenDialog(
  win: BrowserWindow | null,
  options: Electron.OpenDialogOptions
): Promise<Electron.OpenDialogReturnValue> {
  const withFolder = { defaultPath: lastDirectory ?? app.getPath('home'), ...options };
  const result = await present(win, parent => parent
    ? dialog.showOpenDialog(parent, withFolder)
    : dialog.showOpenDialog(withFolder));
  if (!result.canceled && result.filePaths[0]) lastDirectory = path.dirname(result.filePaths[0]);
  return result;
}

/**
 * Ask a question over `win` and resolve with the index of the chosen button.
 * The first button is the default. `dismiss` is the one that counts when the
 * user closes the message without choosing.
 */
export async function askUser(
  win: BrowserWindow | null,
  { dismiss = 0, ...question }: { message: string; detail?: string; buttons: string[]; dismiss?: number },
): Promise<number> {
  // whim has no Dock icon, so a message shown from the tray would open behind
  // whatever the user is working in.
  if (process.platform === 'darwin') app.focus({ steal: true });
  const options: Electron.MessageBoxOptions = {
    type: 'warning', ...question, defaultId: 0, cancelId: dismiss, noLink: true,
  };
  const { response } = await present(win, parent => parent
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options));
  return response;
}
