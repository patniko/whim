import React from 'react';
import { Calendar, Check, Target, User, X } from 'lucide-react';
import { spaceStore } from '../state/space-store';
import { dueInfo } from './list-utils';
import { RowButton } from './RowButton';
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
      <div className="focus-label" aria-hidden="true"><Target size={13} /> FOCUSED</div>
      <div className="focus-content">
        <button type="button" className="row-open focus-desc" onClick={() => actions.onOpen(space.id)}>{space.description || 'Untitled'}</button>
        <div className="focus-meta">
          {space.client ? <span><User size={12} aria-hidden /> {space.client}</span> : null}
          {due.label ? <span className={due.overdue ? 'focus-due overdue' : 'focus-due'}><Calendar size={12} aria-hidden /> {due.label}</span> : null}
        </div>
      </div>
      <RowButton icon={Check} label="Mark as done" onClick={() => actions.onDone(space.id)} />
      <RowButton icon={X} label="Stop focusing" onClick={actions.onClear} />
    </section>
  );
}
