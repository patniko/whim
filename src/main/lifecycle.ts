import { app, BrowserWindow, type WebContents } from 'electron';
import { randomUUID } from 'crypto';
import type { EditorFlushRequest } from '../shared/ipc-contract';
import { askUser } from './ipc/dialog-utils';
import { registerMessage } from './ipc/typed-handler';
import { isRendererReady } from './renderer-ready';

const FLUSH_LIMIT_MS = 15_000;

/** Saves in progress by token. Each takes one answer from every window it asked. */
const flushes = new Map<string, (contents: WebContents, error?: string) => void>();

let stopServices: (() => Promise<void>) | undefined;
/** Saving and stopping in progress. */
let shutdown: Promise<boolean> | undefined;
/** Everything is closed, so nothing may hold up the exit any more. */
let stopped = false;
let reopen = false;

/** `stop` runs once everything is saved. It must not reject: whim exits next, whatever happened. */
export function installLifecycleHandler(stop: () => Promise<void>): void {
  stopServices = stop;
  app.on('before-quit', event => {
    if (stopped) return;
    event.preventDefault();
    void quit();
  });
  registerMessage('lifecycle:flush-result', (event, result) => {
    const error = result?.ok === true ? undefined : result?.error || 'Some changes could not be saved.';
    flushes.get(result?.token)?.(event.sender, error);
  });
}

/**
 * Ask windows to save what they hold. They stay locked until the returned
 * function is called. Rejects when one can't save or doesn't answer, so text is
 * never dropped without the user agreeing to it. A page that has crashed or is
 * still loading has nothing left to save and is skipped.
 */
export async function flushEditors(
  reason: EditorFlushRequest['reason'], targets = BrowserWindow.getAllWindows(),
): Promise<() => void> {
  const editors = targets.filter(win => !win.isDestroyed() && isRendererReady(win)).map(win => win.webContents);
  const token = randomUUID();
  const release = () => {
    for (const editor of editors) {
      if (!editor.isDestroyed()) editor.send('lifecycle:flush-released', token);
    }
  };
  if (!editors.length) return release;

  const waiting = new Set(editors);
  const gone = new Map<WebContents, () => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('A whim window is not responding.')), FLUSH_LIMIT_MS);
      const answer = (editor: WebContents, error?: string) => {
        if (!waiting.delete(editor)) return;
        if (error) reject(new Error(error));
        else if (!waiting.size) resolve();
      };
      flushes.set(token, answer);
      for (const editor of editors) {
        const leave = () => answer(editor);
        gone.set(editor, leave);
        editor.once('render-process-gone', leave);
        editor.once('destroyed', leave);
        editor.send('lifecycle:flush-request', { token, reason } satisfies EditorFlushRequest);
      }
    });
    return release;
  } catch (error) {
    release();
    throw error;
  } finally {
    clearTimeout(timer);
    flushes.delete(token);
    for (const [editor, leave] of gone) {
      editor.removeListener('render-process-gone', leave);
      editor.removeListener('destroyed', leave);
    }
  }
}

/**
 * Save every window, then stop the app's services. Resolves false, with
 * everything still running, when something can't be saved and the user would
 * rather keep whim open.
 */
export function prepareShutdown(reason: 'quit' | 'update'): Promise<boolean> {
  shutdown ??= shutDown(reason).finally(() => { shutdown = undefined; });
  return shutdown;
}

/** Quit once everything is saved. `restart` opens whim again afterwards. */
export async function quit(restart = false): Promise<void> {
  if (shutdown) return;
  reopen = restart;
  if (!await prepareShutdown('quit')) return;
  if (reopen) startAgain();
  else app.exit(0);
}

/** End this whim and open a new one. Only once everything has stopped. */
export function startAgain(): void {
  app.relaunch();
  // After an exit code of 0, a waiting update is installed, which on Windows
  // would close the whim that has just been opened.
  app.exit(1);
}

/** The user opened whim. If it is just quitting, it opens again afterwards. */
export function reopenAfterQuit(): boolean {
  if (!shutdown && !stopped) return false;
  reopen = true;
  return true;
}

async function shutDown(reason: 'quit' | 'update'): Promise<boolean> {
  try {
    await flushEditors(reason);
  } catch (error) {
    const action = reason === 'update' ? 'Restart' : 'Quit';
    const choice = await askUser(BrowserWindow.getFocusedWindow(), {
      message: "Some changes aren't saved",
      detail: `${(error as Error).message}\n\nIf you ${action.toLowerCase()} now, those changes are lost.`,
      buttons: ['Keep whim open', `${action} anyway`],
    });
    if (choice === 0) return false;
  }
  await stopServices?.();
  stopped = true;
  return true;
}
