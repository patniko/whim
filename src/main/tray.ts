import { Tray, Menu, nativeImage, app } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import * as path from 'path';
import {
  toggleWindow,
  getMainWindow,
  getOpenCanvases,
  focusCanvasWindow,
  onCanvasWindowsChanged,
  showMainWindow,
} from './window-manager';
import { getAppRemoteStatus, listTrayWorkers, onAgentListChanged, setAppRemote, type TrayWorker } from './agent-service';
import { askUser } from './ipc/dialog-utils';
import { listActiveArtifacts } from './ipc/canvas-artifact-handlers';
import { openArtifactWindow } from './canvas/artifact-window';
import { onArtifactPublished } from './canvas/canvas-events';
import { subscribeWebRemoteEvents } from './web/event-hub';

let tray: Tray | null = null;
const unsubscribers: Array<() => void> = [];
let rebuildTimer: ReturnType<typeof setTimeout> | null = null;

/** How many reports the tray lists before it stops, so the menu stays usable. */
const MAX_TRAY_REPORTS = 8;

/** Max characters shown for a worker/canvas label in the menu. */
const LABEL_MAX = 50;

function truncate(text: string, max = LABEL_MAX): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function statusIcon(status: TrayWorker['status']): string {
  if (status === 'waiting-approval') return '⏸';
  return '▶';
}

function workerLabel(worker: TrayWorker): string {
  const text = worker.summary?.trim() || worker.selectedText?.trim() || 'Worker';
  return `${statusIcon(worker.status)}  ${truncate(text)}`;
}

function getIconPath(): string {
  const iconName = process.platform === 'win32' ? 'tray-icon-16.png' : 'tray-icon.png';
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'assets', iconName);
  }
  // Dev mode: assets are in src/assets relative to project root
  return path.join(__dirname, '..', '..', 'src', 'assets', iconName);
}

async function buildContextMenu(): Promise<Menu> {
  const remoteEnabled = getAppRemoteStatus().enabled;
  const template: MenuItemConstructorOptions[] = [];

  // Insert a separator only between sections — never as the leading entry.
  const pushSeparator = () => {
    const last = template[template.length - 1];
    if (last && last.type !== 'separator') template.push({ type: 'separator' });
  };

  // ── Active workers ───────────────────────────────────
  const workers = (await listTrayWorkers());
  if (workers.length > 0) {
    pushSeparator();
    template.push({ label: 'Workers', enabled: false });
    for (const worker of workers) {
      template.push({
        label: workerLabel(worker),
        click: () => showMainWindow({ agentId: worker.agentId }),
      });
    }
    if (workers.length === 50) template.push({ label: 'More workers are available in whim', enabled: false });
  }

  // ── Open canvases ────────────────────────────────────
  const canvases = (await getOpenCanvases());
  if (canvases.length > 0) {
    pushSeparator();
    template.push({ label: 'Canvases', enabled: false });
    for (const canvas of canvases) {
      template.push({
        label: truncate(canvas.label),
        click: () => focusCanvasWindow(canvas.winId),
      });
    }
  }

  // ── Reports ──────────────────────────────────────────
  // Backed by the artifact index rather than open windows: the point is to
  // reach a report the user has *not* opened yet.
  let reports: Awaited<ReturnType<typeof listActiveArtifacts>> = [];
  try {
    reports = (await listActiveArtifacts(undefined, MAX_TRAY_REPORTS));
  } catch (error) { console.warn('[tray] Could not refresh reports:', error); }

  if (reports.length > 0) {
    pushSeparator();
    template.push({ label: 'Reports', enabled: false });
    for (const report of reports.slice(0, MAX_TRAY_REPORTS)) {
      template.push({
        label: `📊  ${truncate(report.status?.trim() || report.title)}`,
        click: () => openArtifactWindow({
          spaceId: report.spaceId,
          artifactId: report.artifactId,
          title: report.title,
          focus: true,
        }),
      });
    }
  }

  pushSeparator();
  template.push(
    {
      label: remoteEnabled ? '📱 Remote control ✓' : '📱 Remote control',
      click: () => switchRemoteControl(!remoteEnabled),
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  );

  return Menu.buildFromTemplate(template);
}

async function switchRemoteControl(on: boolean): Promise<void> {
  const result = await setAppRemote(on).catch((error: unknown) => {
    console.error('[tray] Remote control could not be switched:', error);
    return { error: 'Something went wrong. Please try again.' };
  });
  scheduleRebuild();
  if ('error' in result) {
    await askUser(getMainWindow(), {
      message: `Remote control could not be turned ${on ? 'on' : 'off'}`, detail: result.error, buttons: ['OK'],
    });
  }
}

/** Rebuild the tray context menu (e.g. after remote/worker/canvas state changes). */
export async function rebuildTrayMenu(): Promise<void> {
  const target = tray;
  if (!target) return;
  const menu = await buildContextMenu();
  if (tray === target) target.setContextMenu(menu);
}

/** Debounced rebuild — coalesces bursts of worker/canvas change events. */
function scheduleRebuild(): void {
  if (rebuildTimer) clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => {
    rebuildTimer = null;
    void rebuildTrayMenu().catch(error => console.error('[tray] Menu refresh failed:', error));
  }, 100);
}

/** Create and show the system tray icon. Call once after app is ready. */
export async function createTray(): Promise<void> {
  const icon = nativeImage.createFromPath(getIconPath());
  // On macOS, mark as template so it adapts to dark/light menu bar
  if (process.platform === 'darwin') {
    icon.setTemplateImage(true);
  }

  tray = new Tray(icon);
  tray.setToolTip('whim');
  tray.on('click', () => toggleWindow('tray'));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open whim', click: () => toggleWindow('tray') },
    { label: 'Quit', click: () => app.quit() },
  ]));

  // The pointer gets here just before the menu opens. Completing a space, for
  // one, takes its reports off the list without an event of its own.
  tray.on('mouse-enter', scheduleRebuild);

  // Keep the menu fresh as workers and canvases come and go.
  unsubscribers.push(onAgentListChanged(scheduleRebuild));
  unsubscribers.push(onCanvasWindowsChanged(scheduleRebuild));
  unsubscribers.push(onArtifactPublished(scheduleRebuild));
  unsubscribers.push(subscribeWebRemoteEvents(({ channel }) => {
    if (['app:remote-changed', 'space:deleted', 'workspace:changed'].includes(channel)) scheduleRebuild();
  }));
  await rebuildTrayMenu();
}

/** Destroy the tray icon (called on app quit). */
export function destroyTray(): void {
  if (rebuildTimer) {
    clearTimeout(rebuildTimer);
    rebuildTimer = null;
  }
  for (const unsub of unsubscribers.splice(0)) {
    try { unsub(); } catch { /* non-fatal */ }
  }
  if (tray) {
    tray.destroy();
    tray = null;
  }
}
