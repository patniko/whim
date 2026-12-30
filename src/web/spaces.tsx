import React, { useState } from 'react';
import { Check, Repeat, RotateCcw, Trash2 } from 'lucide-react';
import type { ActivityRow } from '../shared/activity-types';
import { formatDue } from '../shared/due-date';
import type { AgentListAllItem } from '../shared/ipc-contract';
import type { ActivityPage, AgentPage, SpacePage, SpaceSummary } from '../shared/paging';
import { timeAgo } from './lib/format';
import { useDraft } from './lib/use-draft';
import type { List } from './lib/use-list';
import { Empty, Rows, useWhim } from './whim';
import { workerTitle } from './workers';

export const spaceId = (space: SpaceSummary) => space.id;

export function SpacesView({ query, onQuery, list, workers }: {
  query: string;
  onQuery: (query: string) => void;
  list: List<SpacePage>;
  workers: List<AgentPage>;
}) {
  const { client, attempt } = useWhim();
  const [text, setText] = useDraft('space');
  const [saving, setSaving] = useState(false);

  async function capture(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    if (await attempt('Could not save this space.', () => client.invoke('space:create', { body: text.trim() }))) setText('');
    list.refresh();
    setSaving(false);
  }

  return (
    <div className="stack">
      <form className="stack" onSubmit={capture}>
        <textarea value={text} onChange={(event) => setText(event.target.value)} readOnly={saving} data-autosave rows={3}
          aria-label="New space" placeholder="What needs to get done?" />
        <button className="primary" disabled={saving || !text.trim()}>{saving ? 'Saving…' : 'Capture'}</button>
      </form>
      <input type="search" value={query} onChange={(event) => onQuery(event.target.value)} aria-label="Search spaces" placeholder="Search spaces" />
      <Rows list={list} what="spaces" rowId={spaceId}
        render={(space) => (
          <SpaceRow space={space} onChanged={list.refresh}
            workers={workers.page?.items.filter((worker) => worker.spaceId === space.id) ?? []} />
        )}
        empty={query.trim()
          ? <Empty title="No matching spaces" detail="Try other words." />
          : <Empty title="No spaces yet" detail="Write down what needs to get done to add one." />} />
    </div>
  );
}

function SpaceRow({ space, workers, onChanged }: { space: SpaceSummary; workers: AgentListAllItem[]; onChanged: () => void }) {
  const { client, attempt, openCanvas, openWorker } = useWhim();
  const done = space.status === 'done';
  const due = done ? null : space.due_at_utc ? formatDue(space.due_at_utc) : space.due_at ? { label: space.due_at, overdue: false } : null;
  const { running = 0, waiting = 0, failed = 0 } = space.agentCounts ?? {};
  const title = space.description || 'Untitled';

  async function change(whatFailed: string, action: () => Promise<unknown>) {
    await attempt(whatFailed, action);
    onChanged();
  }

  return (
    <article className={`card with-ends ${done ? 'done' : ''}`}>
      <button className="check-btn" role="checkbox" aria-checked={done} aria-label={`Done: ${title}`}
        onClick={() => void change('Could not update this space.', () => client.invoke('space:update', space.id, { status: done ? 'captured' : 'done' }))}>
        {done && <Check size={14} strokeWidth={3} aria-hidden />}
      </button>
      <div className="middle">
        <button className="plain" onClick={() => openCanvas(space.id, title)}>
          <span className="title">{title}</span>
          <span className="meta">
            {space.client && <span>{space.client}</span>}
            {due && (due.overdue ? <span className="overdue">{due.label}</span> : <span>due {due.label}</span>)}
            {space.waitingForCopilot && !due && <span>waiting for Copilot</span>}
            {space.recurrence && <Repeat size={13} role="img" aria-label="Repeats" />}
            {running > 0 && <span className="ok">{running} working</span>}
            {waiting > 0 && <span className="attention">needs you</span>}
            {failed > 0 && <span className="overdue">{failed} failed</span>}
            <span>{timeAgo(space.updated_at)}</span>
          </span>
        </button>
        {workers.length > 0 && (
          <div className="chips">
            {workers.map((worker) => (
              <button key={worker.agentId} onClick={() => openWorker(worker.agentId)}>
                <span className={`status-dot ${worker.status}`} /> <span className="chip-label">{workerTitle(worker)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <button className="row-end" aria-label={`Delete ${title}`} onClick={() => {
        if (!confirm(`Delete “${title}”? Its folder and files will be permanently removed.`)) return;
        void change('Could not delete this space.', () => client.invoke('space:delete', space.id));
      }}><Trash2 size={16} aria-hidden /></button>
    </article>
  );
}

export const activityId = (row: ActivityRow) => row.key;

export function ActivityView({ list }: { list: List<ActivityPage> }) {
  const { client, attempt, openCanvas } = useWhim();
  const counts = list.page?.closedCounts;
  return (
    <div className="stack">
      {counts && (
        <dl className="card counts">
          <div><dd>{counts.today}</dd><dt>today</dt></div>
          <div><dd>{counts.week}</dd><dt>this week</dt></div>
          <div><dd>{counts.total}</dd><dt>in total</dt></div>
        </dl>
      )}
      <Rows list={list} what="activity" rowId={activityId}
        empty={<Empty title="Nothing here yet" detail="Spaces you complete show up here." />}
        render={({ spaceId, icon, title, client: customer, agentCount, at }) => {
          const text = (
            <>
              <span className="title">{title}</span>
              <span className="meta">
                {customer && <span>{customer}</span>}
                {agentCount > 0 && <span>{agentCount} {agentCount === 1 ? 'worker' : 'workers'}</span>}
                <span>{timeAgo(at)}</span>
              </span>
            </>
          );
          return (
            <article className="card with-ends">
              <span aria-hidden>{icon}</span>
              {spaceId ? <button className="plain middle" onClick={() => openCanvas(spaceId, title)}>{text}</button> : <div className="middle">{text}</div>}
              {spaceId && <button className="row-end" aria-label={`Restore ${title} to Spaces`}
                onClick={() => void attempt('Could not restore this space.', () => client.invoke('space:unarchive', spaceId)).then(list.refresh)}><RotateCcw size={16} aria-hidden /></button>}
            </article>
          );
        }} />
    </div>
  );
}
