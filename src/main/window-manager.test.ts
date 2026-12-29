import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Windows that behave as Electron's do: `close` can be prevented, `destroy` cannot. */
const { FakeWindow, electron, config } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('events');

  class FakeContents extends EventEmitter {
    sent: unknown[][] = [];
    destroyed = false;
    reload = vi.fn(() => { this.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }); });
    openWindow!: (details: { url: string }) => { action: string };
    setWindowOpenHandler(handler: typeof this.openWindow) { this.openWindow = handler; }
    send(...message: unknown[]) { this.sent.push(message); }
    isDestroyed() { return this.destroyed; }
    getURL() { return 'copilot-whim://app/renderer/index.html'; }
  }

  class FakeWindow extends EventEmitter {
    static all: FakeWindow[] = [];
    static getAllWindows() { return FakeWindow.all.filter(win => !win.destroyed); }
    static getFocusedWindow() { return FakeWindow.getAllWindows().find(win => win.focused) ?? null; }
    id = FakeWindow.all.push(this);
    webContents = new FakeContents();
    visible = false;
    focused = false;
    destroyed = false;
    onTop: boolean;
    bounds: Electron.Rectangle;
    title = '';
    loadURL = vi.fn(async () => {});
    constructor(options: Electron.BrowserWindowConstructorOptions) {
      super();
      this.onTop = options.alwaysOnTop ?? false;
      this.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width!, height: options.height! };
    }
    show() { this.visible = true; this.emit('show'); }
    hide() { this.visible = this.focused = false; this.emit('hide'); }
    focus() { this.focused = true; this.emit('focus'); }
    blur() { this.focused = false; this.emit('blur'); }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault: () => { prevented = true; } });
      if (!prevented) this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = this.webContents.destroyed = true;
      this.focused = false;
      this.emit('closed');
    }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    isResizable() { return true; }
    setResizable() {}
    setSize() {}
    getBounds() { return this.bounds; }
    setBounds(bounds: Electron.Rectangle) { this.bounds = bounds; }
    setAlwaysOnTop(onTop: boolean) { this.onTop = onTop; }
    setTitle(title: string) { this.title = title; }
  }

  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  return {
    FakeWindow,
    config: {} as Record<string, unknown>,
    electron: {
      display,
      messages: new Map<string, (...args: any[]) => void>(),
      app: { isPackaged: false, relaunch: vi.fn(), exit: vi.fn(), on: vi.fn() },
      shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
    },
  };
});
vi.mock('electron', () => ({
  BrowserWindow: FakeWindow,
  app: electron.app,
  shell: electron.shell,
  screen: {
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayNearestPoint: () => electron.display,
    getDisplayMatching: () => electron.display,
  },
  ipcMain: {
    on: (channel: string, listener: (...args: any[]) => void) => { electron.messages.set(channel, listener); },
    handle: vi.fn(),
  },
}));
vi.mock('./config', () => ({
  getConfigValue: (key: string) => config[key],
  setConfigValue: (key: string, value: unknown) => { config[key] = value; },
}));
vi.mock('./storage', () => ({
  getSpace: async () => ({ description: 'Quarterly planning' }),
  withWorkspaceContext: (run: () => unknown) => run(),
}));
const { askUser } = vi.hoisted(() => ({ askUser: vi.fn() }));
vi.mock('./ipc/dialog-utils', () => ({ askUser }));

import { autoHideHold } from './auto-hide';
import { registerIpcHandler } from './ipc/registry';
import { installLifecycleHandler } from './lifecycle';
import {
  closeWorkspaceWindows, createMainWindow, focusCanvasWindow, getMainWindow, getOpenCanvases, onCanvasWindowsChanged,
  openCanvas, openSettingsWindow, registerWindowIpcHandlers, showMainWindow, toggleWindow,
} from './window-manager';

type Win = InstanceType<typeof FakeWindow>;
const releasedDocuments = vi.fn(async (_event: unknown, _id: string, _content: string | null) => ({ success: true }));
registerIpcHandler('canvas:close', releasedDocuments);
registerWindowIpcHandlers();
installLifecycleHandler(async () => {});

const settle = () => vi.advanceTimersByTimeAsync(0);
const send = (win: Win, channel: string, ...args: unknown[]) => electron.messages.get(channel)!({ sender: win.webContents }, ...args);
const pageReady = (win: Win) => send(win, 'window:renderer-ready');
const received = (win: Win, channel: string) => win.webContents.sent.filter(([sent]) => sent === channel);
const crash = (win: Win) => win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
const newest = () => FakeWindow.all.at(-1)!;

/** Answer the page's request to save. */
async function answerSave(win: Win, error?: string): Promise<void> {
  const [, request] = received(win, 'lifecycle:flush-request').at(-1) as [string, { token: string }];
  send(win, 'lifecycle:flush-result', { token: request.token, ok: !error, error });
  await settle();
}

let panel: Win;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const win of FakeWindow.all) win.destroy();
  FakeWindow.all.length = 0;
  electron.display.workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  for (const key of Object.keys(config)) delete config[key];
  config.autoHideSidePane = true;
  createMainWindow({ preloadPath: '/preload.js' });
  panel = newest();
  pageReady(panel);
});
afterEach(() => vi.useRealTimers());

describe('panel', () => {
  it('appears once its page is ready', () => {
    expect(panel.visible).toBe(true);
    expect(received(panel, 'window:shown')).toEqual([['window:shown', { side: 'right', source: 'startup' }]]);
  });

  it('reports coming back, but not appearing for the first time', () => {
    const onShown = vi.fn();
    panel.destroy();
    createMainWindow({ preloadPath: '/preload.js', onShown });
    panel = newest();
    pageReady(panel);
    expect(panel.visible).toBe(true);
    expect(onShown).not.toHaveBeenCalled();
    panel.hide();
    showMainWindow();
    expect(onShown).toHaveBeenCalledTimes(1);
  });

  it('is created again when it is gone, and then opens the chat', () => {
    panel.destroy();
    showMainWindow({ agentId: 'a1' });
    const next = newest();
    expect(next).not.toBe(panel);
    expect(next.visible).toBe(false);
    pageReady(next);
    expect(next.webContents.sent.map(([channel]) => channel)).toEqual(['window:shown', 'main-window:open-agent-chat']);
    expect(getMainWindow()).toBe(next);
  });

  it('is only focused when it is already open, unless there is a chat to show', () => {
    panel.webContents.sent = [];
    showMainWindow();
    expect(panel.focused).toBe(true);
    expect(panel.webContents.sent).toEqual([]);
    showMainWindow({ agentId: 'a1' });
    expect(received(panel, 'main-window:open-agent-chat')).toEqual([['main-window:open-agent-chat', { agentId: 'a1' }]]);
  });

  it('comes back when it is asked for while it slides out', () => {
    panel.close();
    panel.webContents.sent = [];
    showMainWindow();
    expect(received(panel, 'window:shown')).toHaveLength(1);
    vi.advanceTimersByTime(400);
    expect(panel.visible).toBe(true);
  });

  it('hides when closed, even if its page does not react', () => {
    panel.close();
    expect(received(panel, 'window:toggle')).toHaveLength(1);
    vi.advanceTimersByTime(400);
    expect(panel.visible).toBe(false);
    expect(panel.destroyed).toBe(false);
  });

  it('comes forward from behind other windows, and hides from the front', () => {
    config.autoHideSidePane = false;
    panel.focused = false;
    toggleWindow('hotkey');
    expect(panel.focused).toBe(true);
    toggleWindow('hotkey');
    expect(received(panel, 'window:toggle')).toEqual([['window:toggle', { source: 'hotkey' }]]);
  });

  it('fits on a display narrower than the saved width', () => {
    panel.hide();
    config.windowWidth = 1400;
    electron.display.workArea = { x: 100, y: 0, width: 1000, height: 700 };
    showMainWindow();
    expect(panel.bounds).toEqual({ x: 112, y: 12, width: 976, height: 676 });
  });

  it('stays where the user pinned it, but never off the screen', () => {
    send(panel, 'window:set-pinned', true);
    panel.bounds = { x: 600, y: 200, width: 420, height: 520 };
    panel.hide();
    showMainWindow();
    expect(panel.bounds).toEqual({ x: 600, y: 200, width: 420, height: 520 });

    panel.hide();
    electron.display.workArea = { x: 0, y: 0, width: 800, height: 600 };
    showMainWindow();
    expect(panel.bounds).toEqual({ x: 380, y: 80, width: 420, height: 520 });
  });

  it('reloads after a crash, and offers a restart when that does not help', async () => {
    askUser.mockResolvedValue(0);
    crash(panel);
    expect(panel.webContents.reload).toHaveBeenCalledOnce();
    crash(panel);
    await settle();
    expect(panel.destroyed).toBe(true);
    expect(electron.app.relaunch).toHaveBeenCalledOnce();
    expect(electron.app.exit).toHaveBeenCalledOnce();
  });
});

describe('hiding the panel when the user clicks away', () => {
  beforeEach(() => vi.advanceTimersByTime(1000));
  const asked = () => received(panel, 'window:request-hide').length;

  it('hides it if the page does not object', () => {
    panel.blur();
    expect(asked()).toBe(1);
    vi.advanceTimersByTime(400);
    expect(panel.visible).toBe(false);
  });

  it('keeps it open when the page has something to keep', () => {
    panel.blur();
    send(panel, 'window:keep-open');
    vi.advanceTimersByTime(1000);
    expect(panel.visible).toBe(true);
  });

  it('is not triggered by a native dialog, and works again afterwards', () => {
    const release = autoHideHold.take();
    panel.blur();
    expect(asked()).toBe(0);
    release();
    panel.blur();
    expect(asked()).toBe(1);
  });

  it('waits while pinned, and briefly after unpinning', () => {
    send(panel, 'window:set-pinned', true);
    panel.blur();
    send(panel, 'window:set-pinned', false);
    panel.blur();
    expect(asked()).toBe(0);
    vi.advanceTimersByTime(600);
    panel.blur();
    expect(asked()).toBe(1);
  });
});

describe('canvas windows', () => {
  const space = (id: string, title = id) => ({ kind: 'space' as const, id, title });
  const shown = (win: Win) => received(win, 'canvas-window:load-target').map(([, target]) => (target as { id: string }).id);

  function open(target: Parameters<typeof openCanvas>[0]): Win {
    openCanvas(target);
    const win = newest();
    pageReady(win);
    return win;
  }

  it('brings a document that is already open to the front', () => {
    const first = open(space('s1'));
    open(space('s2'));
    first.focused = false;
    openCanvas(space('s1'));
    expect(FakeWindow.getAllWindows()).toHaveLength(3);
    expect(first.focused).toBe(true);
  });

  it('reuses the last canvas for a click in the panel, but never a pinned one', () => {
    const first = open(space('s1'));
    send(panel, 'canvas-window:open', space('s2'));
    expect(shown(first)).toEqual(['s1', 's2']);

    send(first, 'canvas-window:set-always-on-top', true);
    send(panel, 'canvas-window:open', space('s3'));
    pageReady(newest());
    expect(newest()).not.toBe(first);
    expect(newest().onTop).toBe(false);
    expect(shown(first)).toEqual(['s1', 's2']);
  });

  it('shows the latest document when the user picks another before the window has loaded', () => {
    openCanvas(space('s1'));
    const win = newest();
    send(panel, 'canvas-window:open', space('s2'));
    pageReady(win);
    expect(newest()).toBe(win);
    expect(shown(win)).toEqual(['s2']);
  });

  it('keeps its pin when the panel is pinned or unpinned', () => {
    const win = open(space('s1'));
    send(panel, 'window:set-pinned', true);
    expect(win.onTop).toBe(false);
    send(win, 'canvas-window:set-always-on-top', true);
    send(panel, 'window:set-pinned', false);
    expect(win.onTop).toBe(true);
  });

  it('saves and lets go of the document before it closes', async () => {
    const win = open(space('s1'));
    win.close();
    expect(win.destroyed).toBe(false);
    await answerSave(win);
    expect(received(win, 'canvas-window:request-hide')).toHaveLength(1);
    send(win, 'canvas-window:hide-ready');
    expect(win.destroyed).toBe(true);
    expect(received(panel, 'canvas-window:closed')).toHaveLength(1);
  });

  it('closes without saving only if the user says so', async () => {
    const win = open({ kind: 'page', spaceId: 's1', page: 'to do', title: 'To do' });
    askUser.mockResolvedValueOnce(0);
    win.close();
    await answerSave(win, 'The disk is full.');
    expect(win.destroyed).toBe(false);
    expect(releasedDocuments).not.toHaveBeenCalled();

    askUser.mockResolvedValueOnce(1);
    win.close();
    await answerSave(win, 'The disk is full.');
    expect(win.destroyed).toBe(true);
    expect(releasedDocuments.mock.calls[0].slice(1)).toEqual(['__page__s1/to%20do', null]);
  });

  it('shows its document again after a crash', async () => {
    const win = open(space('s1'));
    crash(win);
    await settle();
    expect(releasedDocuments.mock.calls[0].slice(1)).toEqual(['s1', null]);
    pageReady(win);
    expect(shown(win)).toEqual(['s1', 's1']);
  });

  it('are listed and named after their document', async () => {
    const changed = vi.fn();
    const stop = onCanvasWindowsChanged(changed);
    const untitled = open(space('s1', ''));
    const page = open({ kind: 'page', spaceId: 's1', page: 'notes', title: 'notes' });
    send(page, 'canvas-window:update-title', 'Meeting notes');
    await settle();
    expect(page.title).toBe('Meeting notes');
    expect(await getOpenCanvases()).toEqual([
      { winId: untitled.id, label: 'Quarterly planning' }, { winId: page.id, label: 'Meeting notes' },
    ]);

    changed.mockClear();
    page.destroy();
    expect(changed).toHaveBeenCalled();
    expect(await getOpenCanvases()).toHaveLength(1);
    untitled.focused = false;
    focusCanvasWindow(untitled.id);
    expect(untitled.focused).toBe(true);
    stop();
  });

  it('close with Settings when the workspace changes', () => {
    const win = open(space('s1'));
    openSettingsWindow();
    const settings = newest();
    closeWorkspaceWindows();
    expect([win.destroyed, settings.destroyed, panel.destroyed]).toEqual([true, true, false]);
  });
});

describe('settings window', () => {
  it('opens at the requested place, the first time and when it was only hidden', async () => {
    send(panel, 'settings-window:open', { agent: 'reviewer' });
    const win = newest();
    pageReady(win);
    expect(received(win, 'settings-window:refresh')).toEqual([['settings-window:refresh', { agent: 'reviewer' }]]);
    win.emit('ready-to-show');
    win.close();
    await answerSave(win);
    expect(win.visible).toBe(false);
    openSettingsWindow({ tab: 'hotkeys' });
    expect(win.visible).toBe(true);
    expect(received(win, 'settings-window:refresh').at(-1)).toEqual(['settings-window:refresh', { tab: 'hotkeys' }]);
  });
});

describe('links', () => {
  let workspace: string;
  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-links-'));
    config.workspace = workspace;
  });
  afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

  const click = (url: string, win = panel) => win.webContents.openWindow({ url });
  function file(name: string): string {
    const filePath = path.join(workspace, name);
    fs.writeFileSync(filePath, 'text');
    return filePath;
  }

  it('opens web pages and mail in their own apps, never in place of a page of whim', () => {
    click('https://example.com/');
    click('mailto:someone@example.com');
    expect(electron.shell.openExternal.mock.calls).toEqual([['https://example.com/'], ['mailto:someone@example.com']]);
    const preventDefault = vi.fn();
    panel.webContents.emit('will-navigate', { url: 'javascript:alert(1)', preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(electron.shell.openExternal).toHaveBeenCalledTimes(2);
  });

  it('opens a Markdown file of the workspace as a canvas', () => {
    const filePath = file('50% done.md');
    click(pathToFileURL(filePath).href);
    pageReady(newest());
    expect(received(newest(), 'canvas-window:load-target')).toEqual([
      ['canvas-window:load-target', { kind: 'file', filePath, title: '50% done' }],
    ]);
  });

  it('opens documents, but only shows anything that could run', () => {
    const [document, script] = [file('plan.pdf'), file('setup.js')];
    click(pathToFileURL(document).href);
    click(pathToFileURL(script).href);
    expect(electron.shell.openPath.mock.calls).toEqual([[document]]);
    expect(electron.shell.showItemInFolder.mock.calls).toEqual([[script]]);
  });

  it.runIf(process.platform === 'win32')('never contacts another computer', () => {
    click('file://server/share/plan.pdf');
    click('file://server/share/notes.md');
    expect(electron.shell.openPath).not.toHaveBeenCalled();
    expect(electron.shell.showItemInFolder).not.toHaveBeenCalled();
  });

  it('follows a link to a space in the canvas it was clicked in', () => {
    openCanvas({ kind: 'space', id: 's1', title: 'One' });
    const win = newest();
    pageReady(win);
    click('whim://space/s2', win);
    expect(newest()).toBe(win);
    expect(received(win, 'canvas-window:load-target').at(-1)![1]).toMatchObject({ kind: 'space', id: 's2' });
  });
});
