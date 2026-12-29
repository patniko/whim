import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpaceSummary } from '../../shared/paging';
import { spaceStore } from './space-store';

function space(id: string, overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    id, description: id, client: null, due_at: null, due_at_utc: null, recurrence: null, completed_at: null,
    folder: null, session_id: null, source_skill_id: null, status: 'captured', created_at: '', updated_at: '',
    ...overrides,
  };
}
const page = (...items: SpaceSummary[]) => ({ items, total: items.length, nextCursor: null, counts: { open: items.length, closed: 0 } });
const ids = () => spaceStore.getState().spaces.map(({ id }) => id);

describe('spaceStore', () => {
  beforeEach(() => {
    spaceStore.reset();
    spaceStore.setFilter('open');
  });

  it('puts a new space first, and replaces one it already has where it is', () => {
    spaceStore.setPage(page(space('a'), space('b')));
    spaceStore.upsertSpace(space('new'));
    spaceStore.upsertSpace(space('b', { description: 'renamed' }));
    expect(ids()).toEqual(['new', 'a', 'b']);
    expect(spaceStore.getSpace('b')?.description).toBe('renamed');
  });

  it('keeps the focused space, and what it is called, when it is not on the page', () => {
    spaceStore.setPage(page(space('a')));
    spaceStore.setFocusedSpace('a');
    spaceStore.setPage(page(space('b')));
    spaceStore.updateSpaceTitle('a', 'Renamed');
    expect(spaceStore.getState().focusedSummary?.description).toBe('Renamed');
    expect(spaceStore.getSpace('a')?.description).toBe('Renamed');
  });

  it('ignores an answer about a space that is no longer the focused one', () => {
    spaceStore.setFocusedSpace('a');
    spaceStore.setFocusedSpace('b');
    spaceStore.setFocusedSummary('a', space('a'));
    expect(spaceStore.getState().focusedSummary).toBeNull();
    spaceStore.setFocusedSummary('b', space('b'));
    expect(spaceStore.getState().focusedSummary?.id).toBe('b');
  });

  it('drops reads that started before the search or tab changed', () => {
    for (const change of [() => spaceStore.setSearch(true, 'plan'), () => spaceStore.setFilter('closed')]) {
      const request = spaceStore.nextRequestId();
      change();
      expect(spaceStore.isCurrentRequest(request)).toBe(false);
    }
  });

  it('says nothing when a change changes nothing', () => {
    spaceStore.setPage(page(space('a')));
    const listener = vi.fn();
    const stop = spaceStore.subscribe(listener);
    spaceStore.setPage(page(space('a')));
    spaceStore.updateSpaceTitle('a', 'a');
    spaceStore.setSearch(false);
    spaceStore.setFilter('open');
    expect(listener).not.toHaveBeenCalled();
    stop();
  });

  it('forgets everything about a workspace when it is reset', () => {
    spaceStore.setPage(page(space('a')), 'query');
    spaceStore.setSearch(true, 'query');
    spaceStore.setFocusedSpace('a');
    spaceStore.setRecallHint('a', { space_id: 'b', description: 'Similar', completed_at: null, confidence: 1 });
    spaceStore.reset();
    expect(spaceStore.getState()).toEqual({
      spaces: [], page: null, pageQuery: '', failed: false, filter: 'open', searchMode: false, activeSearchQuery: '',
      focusedSpaceId: null, focusedSummary: null, recallHints: new Map(),
    });
  });
});
