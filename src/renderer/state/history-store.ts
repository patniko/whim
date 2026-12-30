import type { ActivityRow } from '../../shared/activity-types';
import type { ActivityPage } from '../../shared/paging';
import { equalPayload, reconcileByKey } from './reconcile';

export interface HistoryState {
  page: (ActivityPage & { trail?: string[] }) | null;
  /** The last read failed, so what is shown may be missing or out of date. */
  failed: boolean;
}

type Listener = () => void;

const initialState = (): HistoryState => ({ page: null, failed: false });

class HistoryStore {
  private state: HistoryState = initialState();
  private listeners: Set<Listener> = new Set();
  private requestCounter = 0;
  private latestRequestId = 0;

  getState(): Readonly<HistoryState> {
    return this.state;
  }

  setPage(page: NonNullable<HistoryState['page']>): void {
    const items: ActivityRow[] = reconcileByKey(this.state.page?.items ?? [], page.items, row => row.key);
    page = { ...page, items };
    if (this.state.failed || !equalPayload(page, this.state.page)) this.update({ page, failed: false });
  }

  setFailed(): void {
    this.update({ ...this.state, failed: true });
  }

  reset(): void {
    this.nextRequestId();
    this.update(initialState());
  }

  nextRequestId(): number {
    this.requestCounter += 1;
    this.latestRequestId = this.requestCounter;
    return this.latestRequestId;
  }

  isCurrentRequest(id: number): boolean {
    return id === this.latestRequestId;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private update(state: HistoryState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

export const historyStore = new HistoryStore();
