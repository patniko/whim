import { mirrorRendererEvent } from './web/event-hub';
import { isMainThread, parentPort } from 'worker_threads';
import type { StorageNotification } from './storage-contract';
import type { IpcEventArgs, IpcEventChannel } from '../shared/ipc-contract';
import { assertWorkspaceContext } from './workspace-context';

/** Tell every window, and every browser, that something happened. */
export function notifyAllWindows<C extends IpcEventChannel>(channel: C, ...args: IpcEventArgs<C>): void {
  if (!isMainThread && parentPort) {
    parentPort.postMessage({ notification: true, channel, args } satisfies StorageNotification);
    return;
  }
  assertWorkspaceContext();
  // Electron APIs exist in the main process, not Node storage workers.
  const { BrowserWindow }: typeof import('electron') = require('electron');
  mirrorRendererEvent(channel, ...args);
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, ...args);
  }
}
