import React from 'react';
import { AlarmClock, ChartColumn, FolderOpen, Play, Plus, Trash2, TriangleAlert } from 'lucide-react';
import { skillStore } from '../state/skill-store';
import { spaceStore } from '../state/space-store';
import { useStore } from './useStore';
import { formatScheduleDate, formatScheduleLabel } from '../scheduled-skills';
import { scheduledRunLabels } from '../../shared/skill-schedule';
import { EmptyState, NotLoaded } from './EmptyState';
import { RowButton } from './RowButton';
import type { Skill } from '../../shared/types';

export interface SkillsListActions {
  onOpen: (skillId: string) => void;
  onNew: () => void;
  onRun: (skillId: string) => void;
  onSchedule: (skillId: string) => void;
  onOpenResult: (spaceId: string) => void;
  /** Make a space for the skill without running it. */
  onCreateSpace: (skillId: string) => void;
  onOpenFolder: (skillId: string) => void;
  onDelete: (skillId: string) => void;
}

function nextRunLabel(nextRunAt: string | null): string {
  if (!nextRunAt) return '';
  const due = new Date(nextRunAt);
  if (Number.isNaN(due.getTime())) return '';
  const diffMs = due.getTime() - Date.now();
  const overdue = diffMs < 0;
  const absMins = Math.floor(Math.abs(diffMs) / 60000);
  if (overdue) {
    if (absMins < 60) return `overdue ${absMins}m`;
    return 'overdue';
  }
  if (absMins < 60) return `in ${absMins}m`;
  const absHrs = Math.floor(absMins / 60);
  if (absHrs < 24) return `in ${absHrs}h`;
  return due.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

const SkillRow = React.memo(function SkillRow({ skill, actions }: { skill: Skill; actions: SkillsListActions }) {
  const details = skill.schedule_details;
  const scheduleText = skill.schedule ? formatScheduleLabel(skill.schedule, skill.schedule_time, skill.schedule_day, details?.timeZone) : '';
  const nextRun = nextRunLabel(details?.nextRunAt ?? skill.next_run_at);
  const outcome = details?.lastRun;
  const outcomeAt = outcome?.completedAt ?? outcome?.startedAt ?? skill.last_run_at;
  const lastRun = outcomeAt ? formatScheduleDate(outcomeAt) : '';
  const resultSpaceId = outcome?.spaceId ?? details?.lastResultRun?.spaceId;
  const suggested = skill.suggested_schedule;

  return (
    <div className="space-item skill-card" data-row data-skill-id={skill.id} onClick={() => actions.onOpen(skill.id)}>
      <div className="space-content">
        <button type="button" data-row-open className="row-open space-desc">
          <span className="skill-emoji" aria-hidden="true">{skill.emoji || '🧩'}</span>{' '}
          {skill.name}
        </button>
        {skill.description ? <div className="skill-description">{skill.description}</div> : null}
        {skill.problem ? <div className="skill-problem"><TriangleAlert size={13} aria-hidden /> <span>{skill.problem}</span></div> : null}
        <div className="space-meta">
          {scheduleText ? <span className="skill-schedule"><AlarmClock size={11} aria-hidden /> {scheduleText}</span> : null}
          {suggested ? <span className="skill-schedule">Suggested: {formatScheduleLabel(suggested.frequency, suggested.time, suggested.day)}</span> : null}
          {nextRun ? <span className="skill-next-run">next: {nextRun}</span> : null}
          {skill.canvas && details?.output !== 'canvas' ? (
            <span className="skill-report" title="Publishes a report when it runs">
              <ChartColumn size={11} aria-hidden /> report
            </span>
          ) : null}
          {lastRun ? <span>last: {lastRun}</span> : null}
        </div>
        {outcome ? (
          <div className={`skill-run-outcome skill-run-${outcome.status}`}>
            <span>{scheduledRunLabels[outcome.status]}</span>
            {outcome.summary ? <span className="skill-run-summary">{outcome.summary}</span> : null}
          </div>
        ) : null}
        {resultSpaceId ? (
          <button type="button" className="skill-result-link"
            onClick={(event) => { event.stopPropagation(); actions.onOpenResult(resultSpaceId); }}>
            Open latest result
          </button>
        ) : null}
      </div>
      <div className="skill-actions">
        <RowButton icon={Play} label="Run now" onClick={() => actions.onRun(skill.id)} />
        <RowButton icon={AlarmClock} label={skill.schedule ? 'Edit schedule' : 'Create schedule'} onClick={() => actions.onSchedule(skill.id)} />
        <RowButton icon={Plus} label="New space for this skill" onClick={() => actions.onCreateSpace(skill.id)} />
        <RowButton icon={FolderOpen} label="Open folder" onClick={() => actions.onOpenFolder(skill.id)} />
        <RowButton icon={Trash2} tone="danger" label="Delete skill" onClick={() => actions.onDelete(skill.id)} />
      </div>
    </div>
  );
});

export function SkillsList({ actions }: { actions: SkillsListActions }): React.ReactElement {
  const { skills, hydrated } = useStore(skillStore);
  const { activeSearchQuery: query } = useStore(spaceStore);

  const filtered = React.useMemo(() => {
    const words = query.toLowerCase();
    return skills.filter(({ name, description }) =>
      name.toLowerCase().includes(words) || description.toLowerCase().includes(words));
  }, [skills, query]);

  if (filtered.length > 0) return <>{filtered.map(skill => <SkillRow key={skill.id} skill={skill} actions={actions} />)}</>;
  if (query) return <EmptyState icon="🔍" title="No matching skills" text="Try a different search." />;
  if (!hydrated) return <NotLoaded what="skills" failed={false} retry={() => {}} />;
  return (
    <EmptyState
      icon="🧩"
      title="No skills yet"
      text="Skills are reusable prompts whim can run on demand or on a schedule."
      cta={{ label: 'Create a skill', onClick: actions.onNew }}
    />
  );
}
