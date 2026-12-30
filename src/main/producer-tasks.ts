import { Hold } from './hold';
import { withTimeout } from './with-timeout';

/**
 * Commands that use the open workspace, which have to wait while it is replaced
 * or closed. Everything else keeps working: first-run setup reads settings and
 * models while the folder the user just chose is opening.
 */
const WORKSPACE_COMMAND = /^(space|activity|canvas|canvas-artifact|agent|chat|subagent|skill|session|cli|workspace:git-[a-z]+|app:set-remote)(:|$)/;

const active = new Set<Promise<unknown>>();
const pause = new Hold();

/** Refuse workspace commands until the returned function is called. */
export function pauseWorkspaceCommands(): () => void {
  return pause.take();
}

export async function runWorkspaceCommand<T>(channel: string, run: () => T): Promise<Awaited<T>> {
  if (!WORKSPACE_COMMAND.test(channel)) return await run();
  if (pause.active) throw new Error('whim is opening or closing a workspace. Try again in a moment.');
  return await observeProducer(Promise.resolve().then(run));
}

/** Keep asynchronous event listeners observable even when the emitter ignores their return value. */
export function observeProducer<T>(operation: Promise<T>): Promise<T> {
  active.add(operation);
  void operation.then(
    () => active.delete(operation),
    error => {
      active.delete(operation);
      console.error('[producer] Background operation failed:', error);
    },
  );
  return operation;
}

/**
 * Wait for running work to finish, whether or not it succeeds. Work that takes
 * longer than the limit, such as a stalled download, is left behind.
 */
export async function drainProducers(limitMs: number): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (active.size) {
    try {
      await withTimeout(Promise.allSettled(active), deadline - Date.now(), 'Work is still running');
    } catch {
      console.warn(`[producer] Stopped waiting for ${active.size} unfinished operations`);
      return;
    }
  }
}
