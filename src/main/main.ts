// Pin userData to a stable, productName-independent location. MUST be first so
// the path is set before any module resolves app.getPath('userData') at load.
import './app-paths';
import './single-instance';
import { app, BrowserWindow, globalShortcut, net, powerMonitor, protocol, session } from 'electron';
import * as path from 'path';
import { initCopilot } from './ai';
import { installAppMenu } from './app-menu';
import { setUpPermissions } from './app-permissions';
import { serveAppRequest } from './app-protocol';
import { ARTIFACT_SCHEME_PRIVILEGES, registerArtifactProtocol } from './canvas/artifact-protocol';
import { resolveSpaceLocation } from './canvas/space-location';
import { getConfigValue, getResolvedHotkeys, loadConfig, takeSettingsWarning } from './config';
import { registerIpcHandlers } from './ipc';
import { askUser } from './ipc/dialog-utils';
import { announceToggleShortcutTaken } from './ipc/settings-handlers';
import { recoverWorkspace } from './ipc/workspace-handlers';
import { installLifecycleHandler, quit, reopenAfterQuit } from './lifecycle';
import { applyNativeTheme } from './native-theme';
import { closeWorkspaceForQuit } from './open-workspace';
import { createTray, destroyTray } from './tray';
import { cleanupAutoUpdater, initAutoUpdater, registerUpdateHandlers } from './update-service';
import { shutdownVoice } from './voice';
import { watchForWrites } from './watch-writes';
import { refreshWebRemoteBindings, stopWebRemoteServer } from './web/server';
import { createMainWindow, registerWindowIpcHandlers, showMainWindow, toggleWindow } from './window-manager';
import { attempt } from './with-timeout';
import { getPerformanceTimings } from '../shared/performance';

let currentToggleAccelerator: string | null = null;
let toggleShortcutRegistered = false;

/** Whether the OS currently has the global toggle shortcut bound to whim. */
export function isToggleShortcutRegistered(): boolean {
  return toggleShortcutRegistered;
}

// Windows toast notifications require an AppUserModelId to be properly
// associated with the app in the notification center.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.patniko.whim');
}

// ── Unexpected errors ───────────────────────────────────

/** Writing to a Copilot CLI or a browser that has just gone away. Whoever was writing deals with that. */
function isBrokenStream(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED';
}

let errorShown = false;

process.on('uncaughtException', error => {
  if (isBrokenStream(error)) {
    console.warn('[main] Ignored a write to a closed stream:', error.message);
    return;
  }
  console.error('[main] Unexpected error:', error);
  // Once is enough: the same error can come back every minute.
  if (errorShown) return;
  errorShown = true;
  void app.whenReady().then(() => askUser(BrowserWindow.getFocusedWindow(), {
    message: 'Something went wrong in whim',
    detail: 'whim is still running, but some things may not work until you restart it.',
    buttons: ['OK', 'Restart whim'],
  })).then(choice => { if (choice === 1) return quit(true); });
});

process.on('unhandledRejection', reason => {
  if (isBrokenStream(reason)) console.warn('[main] Ignored a write to a closed stream:', (reason as Error).message);
  else console.error('[main] Unhandled promise rejection:', reason);
});

// ── Global shortcut ─────────────────────────────────────

/**
 * Register (or re-register) the global toggle-window shortcut.
 * Only unregisters the previous toggle shortcut (not all global shortcuts).
 * Returns true on success, false if the OS refused the binding.
 */
export function registerToggleShortcut(accelerator: string): boolean {
  const previousAccelerator = currentToggleAccelerator;
  if (previousAccelerator) {
    globalShortcut.unregister(previousAccelerator);
  }

  let registered = false;
  try {
    registered = globalShortcut.register(accelerator, () => toggleWindow('hotkey'));
  } catch (err) {
    console.warn(`[main] Invalid global shortcut "${accelerator}":`, err);
  }

  if (registered) {
    currentToggleAccelerator = accelerator;
    toggleShortcutRegistered = true;
  } else {
    console.warn(`[main] Failed to register global shortcut "${accelerator}" — another process may be holding it`);
    // Attempt to restore the previous shortcut
    if (previousAccelerator) {
      try {
        toggleShortcutRegistered = globalShortcut.register(previousAccelerator, () => toggleWindow('hotkey'));
      } catch (err) {
        console.warn(`[main] Failed to restore global shortcut "${previousAccelerator}":`, err);
        toggleShortcutRegistered = false;
      }
    } else {
      toggleShortcutRegistered = false;
    }
  }
  return registered;
}

// Must happen before the app is ready, and only once for all schemes.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'copilot-whim',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  // Canvas artifacts render on their own scheme, and therefore their own origin,
  // so agent-authored HTML can never reach the app renderer's origin or storage.
  ARTIFACT_SCHEME_PRIVILEGES,
]);

// ── Startup ─────────────────────────────────────────────

app.whenReady().then(async () => {
  loadConfig();
  applyNativeTheme();
  const settingsWarning = takeSettingsWarning();
  if (settingsWarning) void askUser(null, { ...settingsWarning, buttons: ['OK'] });

  // Before everything that could go wrong, so that a newer version can fix it.
  registerUpdateHandlers();
  void attempt('Starting the updater', initAutoUpdater);

  // whim's pages, and workspace attachments at copilot-whim://app/workspace/<space folder>/<path>.
  // The microphone needs a real origin, which file:// is not.
  protocol.handle('copilot-whim', request => serveAppRequest(
    request, path.join(__dirname, '..', 'renderer'), getConfigValue('workspace'),
    url => net.fetch(url),
  ));
  // Serve canvas artifacts from an isolated session on their own origin.
  registerArtifactProtocol(resolveSpaceLocation);
  setUpPermissions(session.defaultSession);
  installAppMenu();

  registerIpcHandlers();
  registerWindowIpcHandlers();
  createMainWindow({
    preloadPath: path.join(__dirname, 'preload.js'),
    onShown: () => { void recoverWorkspace(); },
  });

  // The panel works from here on. None of the rest may take it down again.
  void attempt('Creating the tray icon', createTray);
  void attempt('Registering the shortcut', () => {
    if (!registerToggleShortcut(getResolvedHotkeys().toggleWindow)) announceToggleShortcutTaken();
  });
  void attempt('Starting Copilot', initCopilot);
  void attempt('Opening the workspace', recoverWorkspace);
  if (!app.isPackaged) void attempt('Watching the renderer files', reloadOnRendererChanges);

  // Interfaces routinely change while the machine is asleep and the binder's
  // poll timer is suspended, so re-resolve immediately on resume.
  powerMonitor.on('resume', () => { void attempt('Refreshing remote web access', refreshWebRemoteBindings); });
}).catch(async error => {
  console.error('[main] Could not start:', error);
  await attempt('Explaining the failure', () => askUser(null, {
    message: 'whim could not start',
    detail: 'Open whim again. If this keeps happening, install the latest version. Your spaces are not affected.',
    buttons: ['Quit'],
  }));
  app.exit(0); // Any other code would keep a downloaded update from being installed now.
});

/** Dev mode: reload every window when its files are rebuilt. */
function reloadOnRendererChanges(): void {
  watchForWrites(path.join(__dirname, '..', 'renderer'), files => {
    console.log(`[dev] Reloading, because ${files.length === 1 ? files[0] : `${files.length} files`} changed`);
    for (const win of BrowserWindow.getAllWindows()) win.webContents.reload();
  });
}

/** whim was opened again: a second copy on Windows, or from Finder or Spotlight on macOS. */
function reopen(): void {
  if (!reopenAfterQuit()) showMainWindow();
}
app.on('second-instance', reopen);
app.on('activate', reopen);

// Without this, Electron quits with the last window. whim stays in the tray.
app.on('window-all-closed', () => {});

// ── Shutdown ────────────────────────────────────────────

/** Runs once everything is saved. Each part has a time limit, so that quitting always ends. */
installLifecycleHandler(async () => {
  for (const win of BrowserWindow.getAllWindows()) win.hide();
  cleanupAutoUpdater();
  globalShortcut.unregisterAll();
  await attempt('Removing the tray icon', destroyTray);
  await Promise.all([
    attempt('Stopping remote web access', stopWebRemoteServer, 5_000),
    attempt('Stopping dictation', shutdownVoice, 5_000),
    closeWorkspaceForQuit(),
  ]);
  if (process.env.WHIM_PERF === '1') console.info('[perf]', getPerformanceTimings());
});
