import type { WhimAPI } from '../shared/whim-api';

export type { WhimAPI };

const readAPIs = new WeakMap<object, object>();

/** Write-tracking wrappers share their underlying transport's read ownership. */
export function registerReadAPI<T extends object>(wrapper: T, source: T): void {
  readAPIs.set(wrapper, getReadAPI(source));
}

export function getReadAPI<T extends object>(api: T): T {
  return (readAPIs.get(api) as T | undefined) ?? api;
}

/**
 * Typed accessor for the preload-injected IPC bridge.
 * Use this instead of accessing `window.whimAPI` directly.
 */
export function getAPI(): WhimAPI {
  return (window as any).whimAPI;
}
