import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockShowOpenDialog, mockShowMessageBox, mockGetDisplayMatching, createdWindows } = vi.hoisted(() => ({
  mockShowOpenDialog: vi.fn(),
  mockShowMessageBox: vi.fn(),
  mockGetDisplayMatching: vi.fn(),
  createdWindows: [] as any[],
}));

vi.mock('electron', () => {
  class FakeBrowserWindow {
    opts: any;
    destroyed = false;
    ignoredMouse = false;
    shownInactive = false;
    loadedUrl = '';
    constructor(opts: any) {
      this.opts = opts;
      createdWindows.push(this);
    }
    setIgnoreMouseEvents(v: boolean): void { this.ignoredMouse = v; }
    loadURL(url: string): Promise<void> { this.loadedUrl = url; return Promise.resolve(); }
    showInactive(): void { this.shownInactive = true; }
    destroy(): void { this.destroyed = true; }
  }
  return {
    app: { getPath: (name: string) => `/user/${name}`, focus: vi.fn() },
    BrowserWindow: FakeBrowserWindow,
    dialog: { showOpenDialog: mockShowOpenDialog, showMessageBox: mockShowMessageBox },
    screen: {
      getDisplayMatching: mockGetDisplayMatching,
      getDisplayNearestPoint: mockGetDisplayMatching,
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    },
  };
});

import { askUser, showOpenDialog } from './dialog-utils';
import { autoHideHold } from '../auto-hide';

const OPTIONS: Electron.OpenDialogOptions = { properties: ['openDirectory'], defaultPath: '/start' };

/** Stand-in for the real main window. */
function fakeParent(bounds: { x: number; y: number; width: number; height: number }, visible = true): any {
  return {
    getBounds: () => bounds, isAlwaysOnTop: () => true, isDestroyed: () => false, isVisible: () => visible, focus: vi.fn(),
  };
}

const originalPlatform = process.platform;

function setPlatform(value: string): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

describe('showOpenDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createdWindows.length = 0;
    mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    mockGetDisplayMatching.mockReturnValue({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } });
  });

  afterEach(() => {
    setPlatform(originalPlatform);
  });

  it('anchors to the screen when there is no window, since macOS stops the app for a parentless dialog', async () => {
    setPlatform('darwin');
    await showOpenDialog(null, OPTIONS);
    const [anchor] = createdWindows;
    expect(mockShowOpenDialog).toHaveBeenCalledWith(anchor, OPTIONS);
    expect(anchor.opts).toMatchObject({ x: 580, y: 290 });
    expect(anchor.destroyed).toBe(true);
  });

  it('parents directly to the window off macOS', async () => {
    setPlatform('win32');
    const parent = fakeParent({ x: 100, y: 100, width: 420, height: 900 });
    await showOpenDialog(parent, OPTIONS);
    expect(mockShowOpenDialog).toHaveBeenCalledWith(parent, OPTIONS);
    expect(createdWindows).toHaveLength(0);
  });

  it('centers an invisible anchor over the window on macOS', async () => {
    setPlatform('darwin');
    // Narrow strip snapped to the right edge, like the real main window.
    await showOpenDialog(fakeParent({ x: 1480, y: 20, width: 420, height: 1040 }), OPTIONS);

    expect(createdWindows).toHaveLength(1);
    const anchor = createdWindows[0];
    // Window center is x=1690; a 760-wide anchor centered there would start at
    // 1310 and end at 2070, so it must be clamped to the work area.
    expect(anchor.opts.x).toBe(1160);
    expect(anchor.opts.x + anchor.opts.width).toBeLessThanOrEqual(1920);
    expect(anchor.opts.y).toBeGreaterThanOrEqual(0);
    expect(anchor.opts.y + anchor.opts.height).toBeLessThanOrEqual(1080);
    expect(anchor.opts.transparent).toBe(true);
    expect(anchor.opts.frame).toBe(false);
    // Must never paint a visible surface behind the sheet.
    expect(anchor.opts.backgroundColor).toBe('#00000000');
    expect(anchor.opts.roundedCorners).toBe(false);
    expect(anchor.opts.hasShadow).toBe(false);
    expect(anchor.loadedUrl).toContain('background%3Atransparent');
    expect(anchor.shownInactive).toBe(true);
    expect(mockShowOpenDialog).toHaveBeenCalledWith(anchor, OPTIONS);
  });

  it('destroys the anchor even when the dialog rejects', async () => {
    setPlatform('darwin');
    mockShowOpenDialog.mockRejectedValueOnce(new Error('boom'));
    await expect(
      showOpenDialog(fakeParent({ x: 0, y: 0, width: 420, height: 900 }), OPTIONS)
    ).rejects.toThrow('boom');
    expect(createdWindows[0].destroyed).toBe(true);
  });

  it('destroys the anchor after a successful pick', async () => {
    setPlatform('darwin');
    mockShowOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/picked'] });
    const result = await showOpenDialog(fakeParent({ x: 0, y: 0, width: 420, height: 900 }), OPTIONS);
    expect(result.filePaths).toEqual(['/picked']);
    expect(createdWindows[0].destroyed).toBe(true);
  });

  it('falls back to a parentless dialog when the anchor cannot be created', async () => {
    setPlatform('darwin');
    mockGetDisplayMatching.mockImplementation(() => { throw new Error('no display'); });
    await showOpenDialog(fakeParent({ x: 0, y: 0, width: 420, height: 900 }), OPTIONS);
    expect(mockShowOpenDialog).toHaveBeenCalledWith(OPTIONS);
  });

  it('keeps the panel from hiding while the dialog is open, and refocuses it after', async () => {
    setPlatform('win32');
    const parent = fakeParent({ x: 0, y: 0, width: 420, height: 900 });
    mockShowOpenDialog.mockImplementationOnce(async () => {
      expect(autoHideHold.active).toBe(true);
      throw new Error('boom');
    });
    await expect(showOpenDialog(parent, OPTIONS)).rejects.toThrow('boom');
    expect(autoHideHold.active).toBe(false);
    expect(parent.focus).toHaveBeenCalled();
  });

  it('starts at home, then where the user last chose something', async () => {
    vi.resetModules();
    const { showOpenDialog } = await import('./dialog-utils');
    mockShowOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/projects/notes'] });
    await showOpenDialog(null, { properties: ['openDirectory'] });
    await showOpenDialog(null, { properties: ['openDirectory'] });
    expect(mockShowOpenDialog.mock.calls.map(args => args.at(-1).defaultPath)).toEqual(['/user/home', '/projects']);
  });
});

describe('askUser', () => {
  afterEach(() => setPlatform(originalPlatform));

  it('treats a dismissed question as the choice that was named for it', async () => {
    setPlatform('win32');
    mockShowMessageBox.mockImplementation(async (options: Electron.MessageBoxOptions) => ({ response: options.cancelId }));
    const hidden = fakeParent({ x: 0, y: 0, width: 420, height: 900 }, false);
    // A dialog owned by a hidden window may never be seen, so it gets no owner.
    expect(await askUser(hidden, { message: 'Quit?', buttons: ['Keep open', 'Quit'] })).toBe(0);
    expect(await askUser(null, { message: 'Missing', buttons: ['Try again', 'Cancel'], dismiss: 1 })).toBe(1);
  });
});
