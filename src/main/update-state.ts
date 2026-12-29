import type { UpdateState } from '../shared/types';

/**
 * What the user sees of each step of an update. These functions don't touch
 * Electron or electron-updater; `update-service.ts` holds the state and tells
 * the windows. Returning the state as it was means there is nothing new to show.
 */

type Asker = 'auto' | 'manual';

function isOffline(error: unknown): boolean {
  return /net::ERR_(?!CERT)|ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|timed out/.test(String(error));
}

/** What went wrong, for the user. The update log has the original error. */
export function describeUpdateError(error: unknown): string {
  const text = String(error);
  if (isOffline(error)) return "The update server can't be reached. Check your internet connection and try again.";
  if (/read-only volume/i.test(text)) return "whim can't update itself where it is now. Move it to the Applications folder and open it again.";
  if (/ENOSPC|no space left/i.test(text)) return 'The disk is full. Free up some space and try again.';
  return 'Something went wrong. The update log in Settings has the details.';
}

export function startChecking(prev: UpdateState, by: Asker): UpdateState {
  // A background check doesn't take away an update the user has yet to decide about.
  if (by === 'auto' && prev.status === 'available') return prev;
  return { ...prev, status: 'checking', checkInitiatedBy: by, error: undefined };
}

export function updateAvailable(
  prev: UpdateState, version: string | undefined, autoDownload: boolean, by: Asker, now = Date.now(),
): UpdateState {
  // Nor does finding the same one again bring back a banner the user put away.
  if (by === 'auto' && !autoDownload && prev.status === 'available' && prev.version === version) return prev;
  const found = { ...prev, version, lastCheckedAt: now, error: undefined };
  return autoDownload ? { ...found, status: 'downloading', progress: 0 } : { ...found, status: 'available', progress: undefined };
}

export function updateNotAvailable(prev: UpdateState, by: Asker, now = Date.now()): UpdateState {
  // Only someone who asked needs to hear that there is nothing new.
  const status = by === 'manual' ? 'up-to-date' : 'idle';
  return { ...prev, status, lastCheckedAt: now, version: undefined, progress: undefined, error: undefined };
}

export function downloadProgress(prev: UpdateState, percent = 0): UpdateState {
  return { ...prev, status: 'downloading', progress: Math.round(percent), error: undefined };
}

export function updateDownloaded(prev: UpdateState, version = prev.version): UpdateState {
  return { ...prev, status: 'downloaded', version, progress: 100, error: undefined };
}

/** A failure stays visible until the next check: hidden ones are why updates used to never show up. */
export function updateFailed(prev: UpdateState, error: unknown, by: Asker, now = Date.now()): UpdateState {
  if (by === 'auto' && prev.status === 'available') return prev;
  // Being offline is no failure when nobody asked. There is another check in two hours.
  if (by === 'auto' && prev.status === 'checking' && isOffline(error)) return { ...prev, status: 'idle' };
  return { ...prev, status: 'error', error: describeUpdateError(error), lastCheckedAt: now };
}
