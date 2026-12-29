import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Space } from '../shared/types';
import { focusOn, loadFocus } from './focus-mode';
import { spaceStore } from './state/space-store';

const space = (id: string): Space => ({
  id, description: `Space ${id}`, body: null, raw_text: null, client: null, due_at: null, due_at_utc: null,
  recurrence: null, completed_at: null, folder: null, session_id: null, source_skill_id: null, attachments: [],
  status: 'captured', created_at: '', updated_at: '',
});
const focused = () => {
  const { focusedSpaceId, focusedSummary } = spaceStore.getState();
  return { id: focusedSpaceId, title: focusedSummary?.description };
};

describe('focus mode', () => {
  let settings: Map<string, string>;
  const api = {
    getSetting: async (key: string) => settings.get(key) ?? null,
    setSetting: vi.fn(async (key: string, value: string) => { settings.set(key, value); return null; }),
    getSpace: async (id: string) => id === 'deleted' ? null : space(id),
  };
  beforeEach(() => {
    settings = new Map();
    spaceStore.reset();
  });

  it('is there again after a restart, even when the space is not on the first page', async () => {
    await focusOn(api, 'a');
    spaceStore.reset();
    await loadFocus(api, () => true);
    expect(focused()).toEqual({ id: 'a', title: 'Space a' });

    await focusOn(api, null);
    spaceStore.reset();
    await loadFocus(api, () => true);
    expect(focused()).toEqual({ id: null, title: undefined });
  });

  it('shows nothing for a space that was deleted meanwhile', async () => {
    settings.set('focused_intent', 'deleted');
    await loadFocus(api, () => true);
    expect(focused().title).toBeUndefined();
  });

  it('does not overrule a choice made while it was loading, or carry one into another workspace', async () => {
    settings.set('focused_intent', 'a');
    const loading = loadFocus(api, () => true);
    await focusOn(api, 'b');
    await loading;
    expect(focused().id).toBe('b');

    spaceStore.reset();
    await loadFocus(api, () => false);
    expect(focused().id).toBeNull();
  });
});
