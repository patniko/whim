import React from 'react';
import { spaceStore } from '../state/space-store';
import { dueInfo } from './list-utils';
import { useStore } from './useStore';

export interface FocusBannerActions {
  onOpen: (spaceId: string) => void;
  onDone: (spaceId: string) => void;
  onClear: () => void;
}

/** The space being focused on, above every tab. Gone once that space is done or deleted. */
export function FocusBanner({ actions }: { actions: FocusBannerActions }): React.ReactElement | null {
  const { focusedSummary: space } = useStore(spaceStore);
  if (!space || space.status === 'done') return null;

  const due = dueInfo(space);
  return (
    <section className="focus-banner" aria-label="Focused space">
      <div className="focus-label" aria-hidden="true">🎯 FOCUSED</div>
      <div className="focus-content">
        <button type="button" className="row-open focus-desc" onClick={() => actions.onOpen(space.id)}>{space.description || 'Untitled'}</button>
        <div className="focus-meta">
          {space.client ? <span>👤 {space.client} </span> : null}
          {due.label ? <span className={due.overdue ? 'focus-due overdue' : 'focus-due'}>📅 {due.label}</span> : null}
        </div>
      </div>
      <button type="button" className="focus-action" title="Mark as done" aria-label="Mark as done" onClick={() => actions.onDone(space.id)}>✓</button>
      <button type="button" className="focus-action" title="Stop focusing" aria-label="Stop focusing" onClick={actions.onClear}>✕</button>
    </section>
  );
}
