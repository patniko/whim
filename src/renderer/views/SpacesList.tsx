import React from 'react';
import {
  Calendar, ChartColumn, Check, GitPullRequest, Hourglass, Lightbulb, Repeat, Target, Trash2, User, X, Zap,
} from 'lucide-react';
import type { AgentListAllItem } from '../../shared/ipc-contract';
import type { SpaceSummary as Space } from '../../shared/paging';
import type { RecallMatch, Skill, SpaceCanvasArtifact } from '../../shared/types';
import { getAPI } from '../ipc-client';
import { documentTarget, owningSpaceId } from '../document-session';
import { agentStore } from '../state/agent-store';
import { canvasArtifactStore } from '../state/canvas-artifact-store';
import { loadSpacesSnapshot } from '../state/ipc-bridge';
import { skillStore } from '../state/skill-store';
import { spaceStore } from '../state/space-store';
import { Chevron } from './Chevron';
import { DueDateBadge, DueDateField } from './DueDate';
import { EmptyState, focusCaptureInput, NotLoaded } from './EmptyState';
import { timeAgo } from './list-utils';
import { PageControls } from './PageControls';
import { RowButton } from './RowButton';
import { useStore } from './useStore';
import { VirtualRows } from './VirtualRows';

export interface SpacesListActions {
  onOpen: (spaceId: string) => void;
  onToggleDone: (spaceId: string) => void;
  onDelete: (spaceId: string) => void;
  onFocus: (spaceId: string) => void;
  /** Resolves with what to tell the user if the date wasn't set. */
  onSetDue: (spaceId: string, text: string) => Promise<string | null>;
  onOpenReport: (spaceId: string, artifactId: string) => void;
  onOpenWorker: (agent: AgentListAllItem) => void;
}

const NO_WORKERS: AgentListAllItem[] = [];

function WorkerChip({ agent, needsYou, onOpen }: {
  agent: AgentListAllItem;
  needsYou: boolean;
  onOpen: SpacesListActions['onOpenWorker'];
}): React.ReactElement {
  const cloud = agent.source === 'cca';
  const [Icon, look, state] = needsYou || agent.status === 'waiting-approval' ? [Hourglass, 'waiting', 'needs you'] as const
    : agent.status === 'running' ? (cloud ? [GitPullRequest, 'cloud', 'working'] as const : [Zap, 'running', 'working'] as const)
    : agent.status === 'completed' ? [Check, 'completed', 'done'] as const : [X, 'failed', 'failed'] as const;
  const text = agent.selectedText || agent.summary || 'Worker';
  return (
    <button
      type="button"
      className={`mini-agent mini-agent-${look}`}
      data-agent-id={agent.agentId}
      title={agent.quotedText ? `${text}\n\nOn: "${agent.quotedText}"` : text}
      aria-label={`Worker, ${state}: ${text}`}
      onClick={event => { event.stopPropagation(); onOpen(agent); }}
    >
      <Icon className="mini-agent-icon" size={11} aria-hidden />
      <span className="mini-agent-label">{text}</span>
    </button>
  );
}

const CHIPS = 3;

/** The workers of a space. The ones at work or waiting always show, and the others as long as there is room. */
function WorkerChips({ workers, prompts, onOpen }: {
  workers: AgentListAllItem[];
  prompts: ReadonlyMap<string, unknown>;
  onOpen: SpacesListActions['onOpenWorker'];
}): React.ReactElement {
  const [all, setAll] = React.useState(false);
  const isBusy = (agent: AgentListAllItem) => prompts.has(agent.agentId) || agent.status === 'running' || agent.status === 'waiting-approval';
  const busy = workers.filter(isBusy);
  const others = workers.filter(agent => !isBusy(agent));
  const shown = all ? workers : [...busy, ...others.slice(0, Math.max(0, CHIPS - busy.length))];
  const hidden = workers.length - shown.length;
  return (
    <div className="space-agents">
      {shown.map(agent => <WorkerChip key={agent.agentId} agent={agent} needsYou={prompts.has(agent.agentId)} onOpen={onOpen} />)}
      {hidden > 0 || all ? (
        <button type="button" className="mini-agent mini-agent-more" aria-expanded={all}
          onClick={event => { event.stopPropagation(); setAll(!all); }}>
          {all ? 'Show fewer' : `${hidden} more`}
        </button>
      ) : null}
    </div>
  );
}

const SpaceRow = React.memo(function SpaceRow({
  space, isFocused, needsYou, prompts, workers, sourceSkill, report, recallHint, actions,
}: {
  space: Space;
  isFocused: boolean;
  needsYou: boolean;
  prompts: ReadonlyMap<string, unknown>;
  workers: AgentListAllItem[];
  sourceSkill: Skill | undefined;
  report: SpaceCanvasArtifact | null;
  recallHint: RecallMatch | undefined;
  actions: SpacesListActions;
}) {
  const [editingDue, setEditingDue] = React.useState(false);
  const row = React.useRef<HTMLDivElement>(null);
  const done = space.status === 'done';
  const title = space.description || 'Untitled';
  const running = space.agentCounts?.running ?? workers.filter(({ status }) => status === 'running').length;
  const waiting = needsYou || (space.agentCounts?.waiting ?? 0) > 0 || workers.some(({ status }) => status === 'waiting-approval');
  const failed = space.agentCounts ? space.agentCounts.failed > 0 : workers.some(({ status }) => status === 'failed');

  const stopEditing = (): void => {
    setEditingDue(false);
    // The field is going, and whatever has focus next should still be this row.
    if (row.current?.contains(document.activeElement)) row.current.querySelector<HTMLElement>('[data-row-open]')?.focus();
  };

  return (
    <div
      ref={row}
      className={[
        'space-item', done && 'done', isFocused && 'focused',
        running > 0 && 'has-running-agents', waiting && 'has-waiting-agents',
      ].filter(Boolean).join(' ')}
      data-row
      data-id={space.id}
      onClick={() => actions.onOpen(space.id)}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={done}
        aria-label={`Done: ${title}`}
        title={done ? 'Mark as not done' : 'Mark as done'}
        className={done ? 'space-check checked' : 'space-check'}
        onClick={event => { event.stopPropagation(); actions.onToggleDone(space.id); }}
      >
        {done ? <Check size={12} strokeWidth={3} aria-hidden /> : null}
      </button>
      <div className="space-content">
        <button type="button" data-row-open className={running > 0 ? 'row-open space-desc agent-active' : 'row-open space-desc'}>{title}</button>
        <div className="space-meta">
          {sourceSkill ? (
            <span className="source-skill-badge" title={`From skill: ${sourceSkill.name}`}>
              {sourceSkill.emoji || '🧩'} {sourceSkill.name}
            </span>
          ) : null}
          {report ? (
            <button
              type="button"
              className="canvas-artifact-chip"
              title={`Open report: ${report.title}`}
              onClick={event => { event.stopPropagation(); actions.onOpenReport(space.id, report.artifactId); }}
            >
              <ChartColumn size={11} aria-hidden /> {report.status || 'Report'}
            </button>
          ) : null}
          {space.client ? <span><User size={12} aria-hidden /> {space.client}</span> : null}
          {editingDue ? null : <DueDateBadge space={space} edit={() => setEditingDue(true)} />}
          {space.waitingForCopilot && !space.due_at ? (
            <span title="Copilot couldn’t be reached to look for a due date. whim tries again by itself.">Waiting for Copilot</span>
          ) : null}
          {space.recurrence ? <span title="Repeats"><Repeat size={12} role="img" aria-label="Repeats" /></span> : null}
          {running > 0 ? <span className="session-badge running"><Zap size={11} aria-hidden /> {running} working</span> : null}
          {waiting ? <span className="session-badge agent-attention"><Hourglass size={11} aria-hidden /> needs you</span> : null}
          {failed ? <span className="session-badge agent-failed-badge"><X size={11} aria-hidden /> failed</span> : null}
          <span>{timeAgo(space.updated_at)}</span>
        </div>
        {editingDue ? (
          <DueDateField space={space} save={text => actions.onSetDue(space.id, text)} close={stopEditing} />
        ) : null}
        {workers.length > 0 ? <WorkerChips workers={workers} prompts={prompts} onOpen={actions.onOpenWorker} /> : null}
        {recallHint ? (
          <div className="recall-hint">
            <Lightbulb size={12} aria-hidden />
            <span>Similar: &quot;{recallHint.description}&quot;{recallHint.completed_at ? ` (done ${timeAgo(recallHint.completed_at)})` : ''}</span>
          </div>
        ) : null}
      </div>
      <div className="row-actions">
        {done ? null : (
          <>
            {space.due_at || space.due_at_utc ? null : (
              <RowButton icon={Calendar} label="Set a due date" onClick={() => setEditingDue(true)} />
            )}
            <RowButton
              icon={Target}
              label={isFocused ? 'Stop focusing on this space' : 'Focus on this space'}
              pressed={isFocused}
              onClick={() => actions.onFocus(space.id)}
            />
          </>
        )}
        <RowButton icon={Trash2} tone="danger" label="Delete space" onClick={() => actions.onDelete(space.id)} />
      </div>
    </div>
  );
});

export function groupScheduledSpaces(
  spaces: Space[],
  skills: Skill[],
  attentionSpaceIds: ReadonlySet<string>,
): { current: Space[]; history: { skillId: string; name: string; spaces: Space[] }[] } {
  const historyIds = new Set<string>();
  const history: { skillId: string; name: string; spaces: Space[] }[] = [];
  for (const skill of skills) {
    if (skill.schedule_details?.output !== 'canvas') continue;
    const runs = new Map((skill.schedule_runs ?? [])
      .filter(run => run.spaceId)
      .map(run => [run.spaceId!, run]));
    const known = spaces.filter(space => space.source_skill_id === skill.id && runs.has(space.id));
    known.sort((a, b) => {
      const aRun = runs.get(a.id)!;
      const bRun = runs.get(b.id)!;
      return bRun.startedAt.localeCompare(aRun.startedAt);
    });
    const latestRun = [...runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    const older = known.filter(space => {
      if (space.id === latestRun?.spaceId) return false;
      const status = runs.get(space.id)!.status;
      return space.status !== 'done' && !attentionSpaceIds.has(space.id)
        && (status === 'ready' || status === 'empty');
    });
    if (older.length) {
      older.forEach(space => historyIds.add(space.id));
      history.push({ skillId: skill.id, name: skill.name, spaces: older });
    }
  }
  return { current: spaces.filter(space => !historyIds.has(space.id)), history };
}

export function SpacesList({ actions }: { actions: SpacesListActions }): React.ReactElement {
  const { spaces, page, pageQuery, failed, focusedSpaceId, recallHints } = useStore(spaceStore);
  const { agents, prompts } = useStore(agentStore);
  const { skills } = useStore(skillStore);
  useStore(canvasArtifactStore);
  const [expandedHistory, setExpandedHistory] = React.useState<ReadonlySet<string>>(() => new Set());

  const workersBySpace = React.useMemo(() => agentStore.getAgentsBySpace(), [agents]);
  const waitingSpaces = React.useMemo(() => new Set([...prompts.values()].flat().flatMap(({ request }) =>
    owningSpaceId(documentTarget(request.spaceId ?? '')) ?? [])), [prompts]);

  // Search finds finished spaces too; the list itself is what is left to do.
  const shown = React.useMemo(() => pageQuery ? spaces : spaces.filter(({ status }) => status !== 'done'), [spaces, pageQuery]);
  const grouped = React.useMemo(() => {
    if (pageQuery) return { current: shown, history: [] };
    const attention = new Set(waitingSpaces);
    if (focusedSpaceId) attention.add(focusedSpaceId);
    for (const { spaceId, status } of agents) if (status !== 'completed') attention.add(spaceId);
    return groupScheduledSpaces(shown, skills, attention);
  }, [shown, skills, pageQuery, focusedSpaceId, agents, waitingSpaces]);

  const renderRow = (space: Space): React.ReactElement => (
    <SpaceRow
      key={space.id}
      space={space}
      isFocused={space.id === focusedSpaceId}
      needsYou={waitingSpaces.has(space.id)}
      prompts={prompts}
      workers={workersBySpace.get(space.id) ?? NO_WORKERS}
      sourceSkill={skills.find(({ id }) => id === space.source_skill_id)}
      report={canvasArtifactStore.getPrimary(space.id)}
      recallHint={recallHints.get(space.id)}
      actions={actions}
    />
  );

  if (!page && shown.length === 0) {
    return <NotLoaded what="spaces" failed={failed} retry={() => void loadSpacesSnapshot(getAPI(), { invalidate: true })} />;
  }
  return (
    <>
      {shown.length > 0 ? (
        <VirtualRows rows={grouped.current} rowId={space => space.id} render={renderRow} total={page?.total} offset={page?.offset} />
      ) : pageQuery ? (
        <EmptyState icon="🔍" title="No matching spaces" text="Try a different search." />
      ) : (
        <EmptyState
          icon="🎯"
          title="No spaces yet"
          text="Type or say your first idea above. whim notes when it’s due and gives it a page of its own."
          cta={{ label: 'Capture a space', onClick: focusCaptureInput }}
        />
      )}
      {grouped.history.map(group => {
        const expanded = expandedHistory.has(group.skillId);
        return (
          <section className="schedule-history" key={group.skillId} aria-label={`Earlier runs of ${group.name}`}>
            <button
              type="button"
              className="schedule-history-toggle"
              data-row
              data-row-open
              aria-expanded={expanded}
              onClick={() => setExpandedHistory(previous => {
                const next = new Set(previous);
                if (!next.delete(group.skillId)) next.add(group.skillId);
                return next;
              })}
            >
              <Chevron open={expanded} /> {group.name}: earlier runs ({group.spaces.length})
            </button>
            {expanded ? <VirtualRows rows={group.spaces} rowId={space => space.id} render={renderRow} /> : null}
          </section>
        );
      })}
      {page ? (
        <PageControls nextCursor={page.nextCursor} trail={page.trail} scope={pageQuery}
          load={cursor => loadSpacesSnapshot(getAPI(), { cursor })} />
      ) : null}
    </>
  );
}
