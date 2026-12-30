// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorFlushRequest, EditorFlushResult } from '../shared/ipc-contract';
import { FormDrafts, installSaveLifecycle, trackSettingWrites } from './save-lifecycle';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });

describe('durable renderer lifecycle', () => {
  it('locks every shell, awaits durable work, and unlocks only the matching release', async () => {
    let request!: (value: EditorFlushRequest) => void;
    let release!: (token: string) => void;
    const replies: EditorFlushResult[] = [];
    const pending = deferred<void>();
    const lock = vi.fn();
    const cleanup = installSaveLifecycle({
      onEditorFlushRequest: callback => { request = callback; return vi.fn(); },
      onEditorFlushReleased: callback => { release = callback; return vi.fn(); },
      respondEditorFlush: reply => replies.push(reply),
    }, () => pending.promise, vi.fn(), lock);
    request({ token: 'fixture', reason: 'quit' });
    expect(lock).toHaveBeenLastCalledWith(true);
    expect(replies).toEqual([]);
    pending.resolve();
    await vi.waitFor(() => expect(replies).toEqual([{ token: 'fixture', ok: true }]));
    release('stale');
    expect(lock).toHaveBeenLastCalledWith(true);
    release('fixture');
    expect(lock).toHaveBeenLastCalledWith(false);
    cleanup();
  });

  const notice = () => document.querySelector<HTMLElement>('.save-failure');
  const choose = (label: string) => [...notice()!.querySelectorAll('button')].find(button => button.textContent === label)!.click();

  it('holds a window open over a write that failed, until Retry saves it', async () => {
    const write = vi.fn().mockResolvedValue({ ok: true })
      .mockRejectedValueOnce(new Error("Error invoking remote method 'settings:set': Error: The disk is full."));
    const onSettled = vi.fn();
    const tracked = trackSettingWrites(Object.freeze({ setSetting: write }), onSettled);
    await expect(tracked.api.setSetting('theme', 'dark')).rejects.toThrow('disk is full');
    await expect(tracked.flush()).rejects.toThrow('Retry or Discard');
    expect(notice()?.textContent).toContain('The disk is full.');
    expect(notice()?.textContent).not.toContain('remote method');

    choose('Retry');
    await expect(tracked.flush()).resolves.toBeUndefined();
    expect(write).toHaveBeenLastCalledWith('theme', 'dark');
    expect(notice()).toBeNull();
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalled());
  });

  it('forgets a failed write on Discard and asks for the stored values', async () => {
    const onSettled = vi.fn();
    const tracked = trackSettingWrites({ setHotkey: vi.fn().mockRejectedValue(new Error('disk full')) }, onSettled);
    await tracked.api.setHotkey('close', 'Escape').catch(() => {});
    choose('Discard');
    expect(onSettled).toHaveBeenCalled();
    await expect(tracked.flush()).resolves.toBeUndefined();
    expect(notice()).toBeNull();
  });

  it('does not hold a window open over a value that was refused', async () => {
    const tracked = trackSettingWrites({
      setHotkey: async (_key: string) => ({ error: 'Another app is using that shortcut.' }),
      setWebRemoteEnabled: async () => ({ enabled: false, error: 'port in use' }),
    });
    await expect(tracked.api.setHotkey('toggleWindow')).resolves.toMatchObject({ error: expect.any(String) });
    await tracked.api.setWebRemoteEnabled();
    await expect(tracked.flush()).resolves.toBeUndefined();
    expect(notice()).toBeNull();
  });

  it('leaves a failed form to the form, which still has the edits', async () => {
    const tracked = trackSettingWrites({ savePersonas: vi.fn().mockRejectedValue(new Error('disk full')) });
    await tracked.api.savePersonas().catch(() => {});
    await expect(tracked.flush()).resolves.toBeUndefined();
    expect(notice()).toBeNull();
  });

  it('does not clear a settings form modified after its save snapshot', () => {
    const form = document.createElement('form');
    document.body.append(form);
    const drafts = new FormDrafts();
    drafts.changed(form);
    const revision = drafts.revision(form);
    drafts.changed(form);
    expect(drafts.saved(form, revision)).toBe(false);
    expect(drafts.open()).toBe(form);
    expect(drafts.saved(form, drafts.revision(form))).toBe(true);
    expect(drafts.open()).toBeUndefined();
  });
});
