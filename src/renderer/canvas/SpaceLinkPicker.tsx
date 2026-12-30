import React, { useState, useEffect, useId, useRef, useCallback } from 'react';
import { Check, Circle } from 'lucide-react';
import { getAPI } from '../ipc-client';
import { PageControls } from '../views/PageControls';
import type { SpacePage } from '../../shared/paging';
import { keepTabInside } from './editor/floating';

export type SpaceResult = Pick<SpacePage['items'][number], 'id' | 'description' | 'status'>;

interface SpaceLinkPickerProps {
  onSelect: (space: SpaceResult) => void;
  onDismiss: () => void;
}

export function SpaceLinkPicker({ onSelect, onDismiss }: SpaceLinkPickerProps) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<{ query: string; items: SpaceResult[]; nextCursor: string | null } | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  /** Enter was pressed before the results for what was typed were there. */
  const chooseFirst = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const results = page?.items ?? [];
  const isCurrent = page?.query === query;

  const loadPage = useCallback(async (cursor?: string) => {
    const generation = ++request.current;
    const { items, nextCursor } = await getAPI().listSpacePage({ query, cursor, filter: 'all' });
    if (generation !== request.current) return;
    if (chooseFirst.current && items[0]) {
      onSelect(items[0]);
      return;
    }
    chooseFirst.current = false;
    setPage({ query, items, nextCursor });
    setSelectedIndex(0);
  }, [query]); // eslint-disable-line react-hooks/exhaustive-deps

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    request.current++;
    const timer = setTimeout(() => {
      setFailed(false);
      void loadPage().catch(error => {
        console.error('[canvas] Space search failed:', error);
        setFailed(true);
      });
    }, 200);
    return () => { clearTimeout(timer); request.current++; };
  }, [loadPage]);

  // Click outside to dismiss
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        onDismiss();
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [onDismiss]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    keepTabInside(e);
    if (e.key === 'Escape') {
      e.preventDefault();
      onDismiss();
    }
    if (e.target !== inputRef.current) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex(i => Math.max(0, Math.min(i + 1, results.length - 1)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex(i => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!isCurrent) chooseFirst.current = true;
      else if (results[selectedIndex]) onSelect(results[selectedIndex]);
    }
  };

  // Scroll selected item into view
  useEffect(() => {
    const el = containerRef.current?.querySelector('.space-link-picker-item.selected');
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  return (
    <div className="space-link-picker-overlay">
      <div
        className="space-link-picker"
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-label="Link to a space"
        onKeyDown={handleKeyDown}
      >
        <input
          ref={inputRef}
          className="space-link-picker-input"
          type="text"
          placeholder="Search spaces to link…"
          role="combobox"
          aria-label="Search spaces to link"
          aria-autocomplete="list"
          aria-expanded={results.length > 0}
          aria-controls={listId}
          aria-activedescendant={results[selectedIndex] ? `${listId}-${selectedIndex}` : undefined}
          value={query}
          onChange={e => { chooseFirst.current = false; setQuery(e.target.value); }}
        />
        <div className="space-link-picker-results">
          {failed && <p role="alert">Couldn’t search your spaces. Try again.</p>}
          {isCurrent && results.length === 0 && (
            <div className="space-link-picker-empty">No spaces found</div>
          )}
          <div id={listId} role="listbox" aria-label="Spaces">
            {results.map((space, i) => (
              <div
                key={space.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === selectedIndex}
                className={`space-link-picker-item${i === selectedIndex ? ' selected' : ''}${space.status === 'done' ? ' done' : ''}`}
                onMouseEnter={() => setSelectedIndex(i)}
                onClick={() => onSelect(space)}
              >
                {space.status === 'done' ? <Check size={13} aria-hidden /> : <Circle size={13} aria-hidden />}
                <span className="space-link-picker-desc">{space.description || 'Untitled'}</span>
              </div>
            ))}
          </div>
        </div>
        {page && <PageControls nextCursor={page.nextCursor} scope={query} load={loadPage} />}
      </div>
    </div>
  );
}
