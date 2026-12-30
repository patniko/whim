import { app, autoUpdater as systemUpdater, BrowserWindow, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import type { AppUpdater } from 'electron-updater';
import { getConfigValue } from './config';
import { askUser } from './ipc/dialog-utils';
import { registerIpcHandler } from './ipc/registry';
import { notifyAllWindows } from './notify';
import { prepareShutdown, startAgain } from './lifecycle';
import * as step from './update-state';
import { attempt } from './with-timeout';
import type { UpdateState } from '../shared/types';

const CHECK_INTERVAL_MS = 2 * 60 * 60_000;
/** How long whim may take to quit for an update. The system may ask for a password first. */
const INSTALL_LIMIT_MS = 5 * 60_000;

let state: UpdateState = { status: 'disabled' };
/** Only in the installed app. */
let updater: AppUpdater | null = null;
let log: Pick<Console, 'info' | 'error'> = console;
let checkTimer: ReturnType<typeof setInterval> | undefined;
/** Whether the user asked for the latest check or the timer did. */
let checkedBy: 'auto' | 'manual' = 'auto';
let installing = false;

function setState(next: UpdateState): void {
  if (next === state) return;
  state = next;
  announce();
}

function announce(): void {
  notifyAllWindows('update:state-changed', state);
}

export function setAutoDownload(enabled: boolean): void {
  if (updater) updater.autoDownload = enabled;
}

function logFile(): string {
  return path.join(app.getPath('userData'), 'logs', 'update.log');
}

/** Look for a newer version, but never at the cost of one that is on its way or ready. */
function check(by: 'auto' | 'manual'): void {
  if (!updater || ['checking', 'downloading', 'downloaded'].includes(state.status)) {
    // Someone who asked is waiting for an answer.
    if (by === 'manual') {
      checkedBy = by;
      announce();
    }
    return;
  }
  checkedBy = by;
  log.info(`[update] Checking (${by})`);
  updater.checkForUpdates().catch(() => {}); // The `error` event has it too.
}

/**
 * Quit and start the new version. Everything has to stop first, so there is no
 * way back after that: whim either comes back updated, or as it was.
 */
async function install(): Promise<void> {
  if (!updater || state.status !== 'downloaded' || installing) return;
  if (!await prepareShutdown('update')) return;
  installing = true;
  log.info('[update] Installing');
  // The panel answers a request to close by hiding, and whim can't quit around it.
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  setTimeout(() => void installFailed(new Error('whim is still running')), INSTALL_LIMIT_MS);
  try {
    updater.quitAndInstall();
  } catch (error) {
    await installFailed(error);
  }
}

async function installFailed(error: unknown): Promise<void> {
  if (!installing) return;
  installing = false;
  log.error('[update] Could not install:', error);
  await attempt('Explaining the failed update', () => askUser(null, {
    message: "whim couldn't install the update",
    detail: `${step.describeUpdateError(error)}\n\nwhim will start again without it.`,
    buttons: ['OK'],
  }));
  startAgain();
}

/** These also work without the updater, so that Settings can show the version and why there are no updates. */
export function registerUpdateHandlers(): void {
  state = { ...state, currentVersion: app.getVersion() };
  registerIpcHandler('update:get-state', () => state);
  registerIpcHandler('update:check', () => check('manual'));
  registerIpcHandler('update:install', install);

  registerIpcHandler('update:download', () => {
    if (!updater || state.status !== 'available') return;
    setState(step.downloadProgress(state));
    updater.downloadUpdate().catch(() => {}); // The `error` event has it too.
  });

  registerIpcHandler('update:open-log', async () => {
    const file = logFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const problem = await shell.openPath(fs.existsSync(file) ? file : path.dirname(file));
    if (!problem) return { ok: true as const };
    console.error('[update] Could not open the log:', problem);
    return { error: 'No app on this computer could open it.' };
  });
}

export async function initAutoUpdater(): Promise<void> {
  if (!app.isPackaged) return;

  // `as string` leaves its types out. They declare a browser `Window` of their own,
  // which breaks the build of files that parse HTML.
  const { default: fileLog } = await import('electron-log/main' as string);
  fileLog.transports.file.level = 'info';
  fileLog.transports.file.resolvePathFn = logFile;
  fileLog.transports.console.level = false;
  log = fileLog;

  const { autoUpdater } = await import('electron-updater');
  updater = autoUpdater;
  updater.logger = fileLog;
  updater.autoDownload = getConfigValue('autoDownloadUpdates');
  updater.autoInstallOnAppQuit = true;

  updater.on('checking-for-update', () => setState(step.startChecking(state, checkedBy)));
  updater.on('update-available', ({ version }) => setState(step.updateAvailable(state, version, autoUpdater.autoDownload, checkedBy)));
  updater.on('update-not-available', () => setState(step.updateNotAvailable(state, checkedBy)));
  updater.on('download-progress', ({ percent }) => setState(step.downloadProgress(state, percent)));
  // On a Mac the system still has to check and unpack what was downloaded, and
  // may refuse it. It's only ready once that's done.
  if (process.platform === 'darwin') systemUpdater.on('update-downloaded', () => setState(step.updateDownloaded(state)));
  else updater.on('update-downloaded', ({ version }) => setState(step.updateDownloaded(state, version)));
  updater.on('error', error => {
    log.error('[update] Error:', error);
    if (installing) void installFailed(error);
    else setState(step.updateFailed(state, error, checkedBy));
  });

  setState({ ...state, status: 'idle' });
  check('auto');
  checkTimer = setInterval(() => check('auto'), CHECK_INTERVAL_MS);
}

export function cleanupAutoUpdater(): void {
  clearInterval(checkTimer);
}
