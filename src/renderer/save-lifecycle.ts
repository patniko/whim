import type { WhimAPI } from '../shared/whim-api';
import { registerReadAPI } from './ipc-client';
import { describeError } from './lib/describe-error';

/** Every method that stores settings. */
const WRITES = /^(save|setSetting$|setHotkey$|resetHotkeys$|updateProfile$|setWebRemote|regenerateWebRemote|revokeWebRemote)/;
/** Saved from a form, which stays open with the message and its own Save and Cancel. */
const FORM_WRITES = /^(save|setWebRemoteConfig$)/;

/** The message about changes that did not reach disk, shown in the window that made them. */
function createFailureNotice(retry: () => void, discard: () => void): (message: string | null) => void {
  const text = document.createElement('span');
  const notice = document.createElement('div');
  notice.className = 'save-failure';
  notice.setAttribute('role', 'alert');
  notice.append(text);
  for (const [label, action] of [['Retry', retry], ['Discard', discard]] as const) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'workspace-btn';
    button.textContent = label;
    button.addEventListener('click', action);
    notice.append(button);
  }
  return message => {
    if (message === null) notice.remove();
    else {
      text.textContent = message;
      if (!notice.isConnected) document.body.append(notice);
    }
  };
}

/**
 * Follow setting writes, so that no window closes over one that is still
 * running or that never reached disk. A value whim refuses is an answer, not a
 * failure: it comes back as a result, and the caller shows it by the field.
 * `onSettled` runs once failed writes were retried or discarded, when controls
 * have to show what is stored now.
 */
export function trackSettingWrites<T extends object>(api: T, onSettled: () => void = () => {}) {
  const pending = new Set<Promise<unknown>>();
  const failures = new Map<string, { error: unknown; retry: () => Promise<unknown> }>();
  const showNotice = createFailureNotice(
    async () => {
      await Promise.allSettled([...failures.values()].map(({ retry }) => retry()));
      if (!failures.size) onSettled();
    },
    () => { failures.clear(); render(); onSettled(); },
  );
  const render = () => {
    const latest = [...failures.values()].pop();
    showNotice(latest ? describeError(latest.error, { fallback: 'This change could not be saved.' }) : null);
  };
  // Electron freezes contextBridge objects. Proxying that object directly
  // cannot legally replace its non-configurable function properties.
  const tracked = new Proxy({ ...api }, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof key !== 'string' || typeof value !== 'function' || !WRITES.test(key)) return value;
      return (...args: unknown[]) => {
        // The first argument names the setting or shortcut, where there is more than one.
        const setting = typeof args[0] === 'string' ? args[0] : key;
        const write = (): Promise<unknown> => {
          const operation = Promise.resolve().then(() => Reflect.apply(value, target, args));
          pending.add(operation);
          void operation.then(
            () => { failures.delete(setting); },
            error => { if (!FORM_WRITES.test(key)) failures.set(setting, { error, retry: write }); },
          ).finally(() => { pending.delete(operation); render(); });
          return operation;
        };
        return write();
      };
    },
  });
  registerReadAPI(tracked, api);
  return {
    api: tracked,
    async flush() {
      while (pending.size) await Promise.allSettled(pending);
      if (failures.size) throw new Error('A change could not be saved. Choose Retry or Discard first.');
    },
  };
}

export function installSaveLifecycle(
  api: Pick<WhimAPI, 'onEditorFlushRequest' | 'onEditorFlushReleased' | 'respondEditorFlush'>,
  flush: () => Promise<void>,
  showError: (error: string) => void,
  lock: (locked: boolean) => void = () => {},
): () => void {
  let running: Promise<void> | undefined;
  let token: string | undefined;
  const released = api.onEditorFlushReleased(releasedToken => {
    if (releasedToken === token) { token = undefined; lock(false); }
  });
  const unsubscribe = api.onEditorFlushRequest(request => {
    token = request.token;
    lock(true);
    const current = running ??= flush();
    void current.then(() => {
      api.respondEditorFlush({ token: request.token, ok: true });
    }, error => {
      const message = describeError(error, { fallback: "whim couldn't save everything. Your changes are still here; try again." });
      lock(false);
      showError(message);
      api.respondEditorFlush({ token: request.token, ok: false, error: message });
    }).finally(() => { if (running === current) running = undefined; });
  });
  return () => { unsubscribe(); released(); lock(false); };
}

export class FormDrafts {
  private versions = new WeakMap<Element, number>();
  private dirty = new Set<Element>();
  changed(form: Element): void {
    this.versions.set(form, this.revision(form) + 1);
    this.dirty.add(form);
  }

  revision(form: Element): number { return this.versions.get(form) ?? 0; }
  isDirty(form: Element): boolean { return this.dirty.has(form) && form.isConnected; }
  /** A form with edits that are not saved yet, if there is one. */
  open(): Element | undefined { return [...this.dirty].find(form => form.isConnected); }
  saved(form: Element, revision: number): boolean {
    if (this.revision(form) !== revision) return false;
    this.dirty.delete(form);
    return true;
  }
}
