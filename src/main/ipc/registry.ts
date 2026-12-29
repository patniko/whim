/**
 * A record of every command handler the app registers.
 *
 * The browser runs the real renderer, so it calls every command the desktop
 * does. Registration goes through here, the handler is recorded as it is
 * installed, and the web gateway dispatches to the same function the desktop
 * calls. There is only one implementation of any command, and a new desktop
 * feature reaches the browser without anyone porting it.
 *
 * `ipcMain.handle` is still what actually runs for the desktop; this only
 * observes. Registering directly with `ipcMain.handle` is not an error — it
 * just means the command is invisible to the web remote, which `registry.test`
 * asserts is never true of a channel classified `allow`.
 */

import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { withWorkspaceContext } from '../storage';
import { runWorkspaceCommand } from '../producer-tasks';
import type { IpcCommandArgs, IpcCommandChannel, IpcCommandResult, IpcMessageChannel, IpcMessages } from '../../shared/ipc-contract';

type AnyHandler = (event: IpcMainInvokeEvent, ...args: any[]) => unknown;

const handlers = new Map<string, AnyHandler>();

/**
 * Register a command handler for both transports.
 *
 * Drop-in replacement for `ipcMain.handle`.
 */
export function registerIpcHandler<C extends IpcCommandChannel>(
  channel: C,
  handler: (event: IpcMainInvokeEvent, ...args: IpcCommandArgs<C>) => IpcCommandResult<C> | Promise<IpcCommandResult<C>>,
): void {
  const scoped: AnyHandler = async (event, ...args) => withWorkspaceContext(
    () => runWorkspaceCommand(channel, () => (handler as AnyHandler)(event, ...args)));
  handlers.set(channel, scoped);
  ipcMain.handle(channel, scoped);
}

/** Listen for a message from a window that expects no answer. Browsers can't send these. */
export function registerMessage<C extends IpcMessageChannel>(
  channel: C, listener: (event: IpcMainEvent, ...args: IpcMessages[C]['args']) => void,
): void {
  ipcMain.on(channel, listener as (event: IpcMainEvent, ...args: unknown[]) => void);
}

/**
 * Call a registered handler outside of Electron IPC.
 *
 * The `event` argument is the one piece that cannot be honest here: there is
 * no `WebContents` behind a browser request. Handlers that genuinely need it
 * are window- and dialog-bound (`dialog:select-folder`, `workspace:select`,
 * `canvas-window:*`), and none of them is classified `allow`, so they never
 * reach this path. Passing a stub rather than a fake `WebContents` keeps
 * that assumption loud: if one ever does get here, it throws a clear error
 * instead of silently acting on the wrong window.
 */
export async function callRegisteredHandler(channel: string, args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) {
    throw new Error(`No handler registered for channel: ${channel}`);
  }
  return handler(nonElectronInvokeEvent(channel), ...args);
}

function nonElectronInvokeEvent(channel: string): IpcMainInvokeEvent {
  const unavailable = (): never => {
    throw new Error(
      `Handler for "${channel}" needs the calling window, which does not exist for a web remote request. ` +
        'Classify the channel desktop-only in web-access.ts, or give it a window-independent implementation.',
    );
  };
  return new Proxy({} as IpcMainInvokeEvent, {
    get: unavailable,
    has: unavailable,
  });
}
