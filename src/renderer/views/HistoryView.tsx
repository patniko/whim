import React from 'react';
import { CalendarClock, SquareTerminal, Undo2, Zap } from 'lucide-react';
import type { ActivityRow } from '../../shared/activity-types';
import { getAPI } from '../ipc-client';
import { historyStore } from '../state/history-store';
import { loadHistorySnapshot } from '../state/ipc-bridge';
import { ActivityStatsPanel } from './ActivityStatsPanel';
import { dayKey, dayLabel, rowTime } from './activity-rows';
import { EmptyState, NotLoaded } from './EmptyState';
import { PageControls } from './PageControls';
import { RowButton } from './RowButton';
import { useStore } from './useStore';
import { VirtualRows } from './VirtualRows';

export interface HistoryViewActions {
  onOpen: (spaceId: string) => void;
  onRestore: (spaceId: string) => void;
}

const ActivityRowItem = React.memo(function ActivityRowItem({ row, actions }: {
  row: ActivityRow;
  actions: HistoryViewActions;
}) {
  const { spaceId } = row;
  return (
    <div
      className={`activity-row activity-row--${row.variant}${spaceId ? ' clickable' : ''}`}
      data-row
      data-id={spaceId ?? undefined}
      onClick={spaceId ? () => actions.onOpen(spaceId) : undefined}
    >
      <span className="activity-row-icon" aria-hidden="true">{row.icon}</span>
      {spaceId
        ? <button type="button" data-row-open className="row-open activity-row-title" title={row.title}>{row.title}</button>
        : <span className="activity-row-title" title={row.title}>{row.title}</span>}
      <span className="activity-row-tags">
        {row.client ? <span className="activity-tag">{row.client}</span> : null}
        {row.agentCount > 0 ? (
          <span className="activity-tag activity-tag--agents" title={`${row.agentCount} ${row.agentCount === 1 ? 'worker' : 'workers'}`}><Zap size={9} aria-hidden />{row.agentCount}</span>
        ) : null}
        {row.hasSession && row.agentCount === 0 ? (
          <span className="activity-tag activity-tag--agents" title="Worked on in a terminal"><SquareTerminal size={10} aria-hidden /></span>
        ) : null}
        {row.rescheduled > 0 ? (
          <span className="activity-tag" title={`Rescheduled ${row.rescheduled === 1 ? 'once' : `${row.rescheduled} times`}`}><CalendarClock size={10} aria-hidden />{row.rescheduled}</span>
        ) : null}
        {row.duration ? <span className="activity-tag">{row.duration}</span> : null}
      </span>
      <span className="activity-row-time">{rowTime(row.at)}</span>
      {spaceId
        ? <RowButton icon={Undo2} label={`Move ${row.title} back to Spaces`} onClick={() => actions.onRestore(spaceId)} />
        : <span />}
    </div>
  );
});

export function HistoryView({ actions }: { actions: HistoryViewActions }): React.ReactElement {
  const { page, failed } = useStore(historyStore);

  const reload = (): void => void loadHistorySnapshot(getAPI(), { invalidate: true });
  if (!page) return <><ActivityStatsPanel /><NotLoaded what="activity" failed={failed} retry={reload} /></>;

  const now = new Date();
  const startsDay = (index: number): boolean =>
    index === 0 || dayKey(page.items[index].at) !== dayKey(page.items[index - 1].at);

  return (
    <>
      <ActivityStatsPanel />
      {page.items.length === 0 ? (
        <EmptyState icon="✨" title="Nothing here yet" text="Spaces you finish show up here, day by day." />
      ) : (
        <VirtualRows rows={page.items} rowId={row => row.key} total={page.total} offset={page.offset} render={(row, index) => (
          <>
            {startsDay(index) ? <h2 className="activity-day-heading">{dayLabel(dayKey(row.at), now)}</h2> : null}
            <ActivityRowItem row={row} actions={actions} />
          </>
        )} />
      )}
      <PageControls nextCursor={page.nextCursor} trail={page.trail} scope="activity"
        load={cursor => loadHistorySnapshot(getAPI(), { cursor })} />
    </>
  );
}
