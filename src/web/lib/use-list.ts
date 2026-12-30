import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Page } from '../../shared/paging';
import { coalesce } from './coalesce';

export interface List<P> {
  /** Null until the first page arrived. */
  page: P | null;
  failed: boolean;
  refresh: () => void;
  /** Show one page more. */
  more: () => void;
}

/**
 * A list that starts at the top and gets longer on request. Refreshing loads
 * everything shown so far again, so nothing jumps away. `load` must keep its
 * identity until it loads something else, such as other search results. The
 * list also refreshes when `resyncs` changes.
 */
export function useList<T, P extends Page<T>>(
  load: (cursor?: string) => Promise<P>, rowId: (row: T) => string, resyncs: number,
): List<P> {
  const [page, setPage] = useState<P | null>(null);
  const [failed, setFailed] = useState(false);
  const pages = useRef(1);
  const latest = useRef(load);

  const refresh = useMemo(() => coalesce(async () => {
    const loadPage = latest.current;
    try {
      let list = await loadPage();
      for (let count = 1; count < pages.current && list.nextCursor; count++) {
        const next = await loadPage(list.nextCursor);
        // A row can move to the next page between the two requests.
        const known = new Set(list.items.map(rowId));
        list = { ...next, items: [...list.items, ...next.items.filter((row) => !known.has(rowId(row)))] };
      }
      if (loadPage !== latest.current) return;
      setPage(list);
      setFailed(false);
    } catch (error) {
      console.warn('[web] List could not be loaded:', error);
      if (loadPage === latest.current) setFailed(true);
    }
  }), [rowId]);

  useEffect(() => {
    latest.current = load;
    pages.current = 1;
  }, [load]);
  useEffect(() => { void refresh(); }, [load, refresh, resyncs]);

  const more = useCallback(() => {
    pages.current++;
    void refresh();
  }, [refresh]);

  return { page, failed, refresh, more };
}
