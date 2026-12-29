import type { SpaceSummary as Space, SpacePage } from '../../shared/paging';
import { toSpaceSummary } from '../../shared/paging';
import type { RecallMatch } from '../../shared/types';
import { equalPayload, reconcileByKey } from './reconcile';

export type SpaceFilter = 'open' | 'agents' | 'skills' | 'closed';

export interface SpaceState {
  /** One page of open spaces, or of everything that matches `pageQuery`. */
  spaces: Space[];
  page: (SpacePage & { trail?: string[] }) | null;
  /** The search the page answers. It trails `activeSearchQuery` while results load. */
  pageQuery: string;
  /** The last read failed, so what is shown may be missing or out of date. */
  failed: boolean;
  filter: SpaceFilter;
  searchMode: boolean;
  activeSearchQuery: string;
  focusedSpaceId: string | null;
  focusedSummary: Space | null;
  /** Transient "similar previous space" hints, keyed by space id. */
  recallHints: Map<string, RecallMatch>;
}

type Listener = () => void;

const emptyLists = () => ({
  spaces: [], page: null, pageQuery: '', failed: false, searchMode: false, activeSearchQuery: '',
  focusedSpaceId: null, focusedSummary: null, recallHints: new Map<string, RecallMatch>(),
});

class SpaceStore {
  private state: SpaceState = { ...emptyLists(), filter: 'open' };
  private listeners: Set<Listener> = new Set();
  private requestCounter = 0;
  private latestRequestId = 0;

  getState(): Readonly<SpaceState> {
    return this.state;
  }

  setPage(page: NonNullable<SpaceState['page']>, pageQuery = ''): void {
    const spaces = reconcileByKey(this.state.spaces, page.items, space => space.id);
    page = { ...page, items: spaces };
    if (spaces === this.state.spaces && pageQuery === this.state.pageQuery && !this.state.failed
      && equalPayload(page, this.state.page)) return;
    this.update({
      spaces, page, pageQuery, failed: false,
      focusedSummary: spaces.find(space => space.id === this.state.focusedSpaceId) ?? this.state.focusedSummary,
    });
  }

  setFailed(): void {
    this.update({ failed: true });
  }

  /**
   * Insert a space at the top of the list, or replace it in place if a space
   * with the same id already exists. Used for optimistic insertion right after
   * creation so the new row renders without a full list reload.
   */
  upsertSpace(space: Space): void {
    space = toSpaceSummary(space);
    this.nextRequestId();
    const existingIdx = this.state.spaces.findIndex(s => s.id === space.id);
    let spaces: Space[];
    if (existingIdx >= 0) {
      spaces = this.state.spaces.slice();
      spaces[existingIdx] = space;
    } else {
      spaces = [space, ...this.state.spaces];
    }
    spaces = reconcileByKey(this.state.spaces, spaces, item => item.id);
    if (spaces !== this.state.spaces) this.update({ spaces });
  }

  updateSpaceTitle(id: string, title: string): void {
    this.nextRequestId();
    const rename = (space: Space): Space =>
      space.id === id && space.description !== title ? { ...space, description: title } : space;
    const spaces = this.state.spaces.map(rename);
    const focusedSummary = this.state.focusedSummary && rename(this.state.focusedSummary);
    if (focusedSummary === this.state.focusedSummary && spaces.every((space, i) => space === this.state.spaces[i])) return;
    this.update({ spaces, focusedSummary });
  }

  setFilter(filter: SpaceFilter): void {
    if (filter === this.state.filter) return;
    this.nextRequestId();
    this.update({ filter });
  }

  setSearch(searchMode: boolean, query = ''): void {
    if (searchMode === this.state.searchMode && query === this.state.activeSearchQuery) return;
    this.nextRequestId();
    this.update({ searchMode, activeSearchQuery: query });
  }

  setFocusedSpace(id: string | null): void {
    this.update({ focusedSpaceId: id, focusedSummary: id ? this.getSpace(id) ?? null : null });
  }

  /** What the focused space says now; null once it is gone. */
  setFocusedSummary(id: string, space: Space | null): void {
    if (id === this.state.focusedSpaceId) this.update({ focusedSummary: space ? toSpaceSummary(space) : null });
  }

  setRecallHint(spaceId: string, match: RecallMatch | null): void {
    const recallHints = new Map(this.state.recallHints);
    if (match) recallHints.set(spaceId, match);
    else recallHints.delete(spaceId);
    this.update({ recallHints });
  }

  /** Reserve a new request id. Latest reservation wins. */
  nextRequestId(): number {
    this.requestCounter += 1;
    this.latestRequestId = this.requestCounter;
    return this.latestRequestId;
  }

  /** True if the given id is still the latest reserved id. */
  isCurrentRequest(id: number): boolean {
    return id === this.latestRequestId;
  }

  reset(): void {
    this.nextRequestId();
    this.update(emptyLists());
  }

  /** Subscribe to state changes. Returns an unsubscribe function (useSyncExternalStore-compatible). */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSpace(id: string): Space | undefined {
    return this.state.spaces.find(i => i.id === id) ?? (this.state.focusedSummary?.id === id ? this.state.focusedSummary : undefined);
  }

  private update(changes: Partial<SpaceState>): void {
    this.state = { ...this.state, ...changes };
    for (const listener of this.listeners) listener();
  }
}

export const spaceStore = new SpaceStore();
