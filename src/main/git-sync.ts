/**
 * Keeps the counts of changes to push and pull current, by fetching from the
 * remote now and then. Windows are told when they change.
 */
import { getConfigValue } from './config';
import { notifyAllWindows } from './notify';
import { cancelGitPolling, getGitSyncStatus, gitFetchOrigin } from './workspace';

const FIRST_CHECK_MS = 2_000;
const INTERVAL_MS = 60_000;
/** A remote that can't be reached is asked less and less, down to about once an hour. */
const MAX_BACKOFF = 6;

let timer: ReturnType<typeof setTimeout> | undefined;
/** Goes up whenever checking stops or restarts, which makes any check in progress stale. */
let run = 0;
let failures = 0;
let announced = '';

export function startGitSync(): void {
  announced = '';
  failures = 0;
  schedule(FIRST_CHECK_MS);
}

export function stopGitSync(): void {
  run++;
  clearTimeout(timer);
  cancelGitPolling();
}

/** Check now, such as after a push, instead of when the next check is due. */
export function refreshGitSync(): void {
  schedule(0);
}

function schedule(delayMs: number): void {
  stopGitSync();
  const current = run;
  timer = setTimeout(() => { void check(current); }, delayMs);
}

async function check(current: number): Promise<void> {
  const workspace = getConfigValue('workspace');
  if (!workspace) return;
  try {
    await gitFetchOrigin(workspace, true);
    failures = 0;
  } catch {
    failures = Math.min(failures + 1, MAX_BACKOFF);
    if (process.env.WHIM_PERF === '1') console.info('[perf:git-poll]', { failures });
  }
  if (current !== run) return;
  try {
    const status = await getGitSyncStatus(workspace);
    if (current !== run) return;
    if (announced !== JSON.stringify(status)) {
      announced = JSON.stringify(status);
      notifyAllWindows('workspace:git-sync-changed', status);
    }
  } catch (error) {
    console.warn('[git-sync] Could not read the sync status:', error);
  }
  if (current === run) schedule(INTERVAL_MS * 2 ** failures);
}
