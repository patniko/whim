// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Skill, Space } from '../../shared/types';
import type { ScheduledRunStatus } from '../../shared/skill-schedule';
import { spaceStore } from '../state/space-store';
import { skillStore } from '../state/skill-store';
import { agentStore } from '../state/agent-store';
import type { AgentListAllItem } from '../../shared/ipc-contract';
import type { SpaceSummary } from '../../shared/paging';
import { groupScheduledSpaces, SpacesList, type SpacesListActions } from './SpacesList';
import { focusNextRow } from './row-navigation';

function space(id: string, source_skill_id: string | null = 'messages'): Space {
  return {
    id, description: id, source_skill_id, body: '', raw_text: '', client: null,
    due_at: null, due_at_utc: null, recurrence: null, completed_at: null, folder: null,
    attachments: [], status: 'captured', created_at: '', updated_at: '',
  };
}
function scheduledSkill(status: ScheduledRunStatus = 'ready'): Skill {
  return {
    id: 'messages', name: 'Missed messages', description: '', emoji: '', folder: '', filePath: '',
    schedule: 'daily', schedule_time: '09:00', schedule_day: null, next_run_at: null,
    last_run_at: null, created_at: '', updated_at: '',
    schedule_details: {
      id: 'schedule', skillId: 'messages', frequency: 'daily', time: '09:00', day: null, enabled: true,
      output: 'canvas', createdAt: '', updatedAt: '', nextRunAt: null,
      timeZone: 'UTC', intent: '', readOnlyServers: [],
    },
    schedule_runs: [
      { id: 'old-run', scheduledAt: '2026-09-06T09:00:00Z', startedAt: '2026-09-06T09:00:00Z', status, attempt: 1, spaceId: 'older' },
      { id: 'new-run', scheduledAt: '2026-09-07T09:00:00Z', startedAt: '2026-09-07T09:00:00Z', status: 'ready', attempt: 1, spaceId: 'newest' },
    ],
  };
}
const spaces = [space('older'), space('manual'), space('newest'), space('unrelated', null)];

describe('scheduled history provenance', () => {
  it('groups only known older completed runs, retaining manual and unrelated spaces', () => {
    const result = groupScheduledSpaces(spaces, [scheduledSkill()], new Set());
    expect(result.current.map(s => s.id)).toEqual(['manual', 'newest', 'unrelated']);
    expect(result.history[0].spaces.map(s => s.id)).toEqual(['older']);
  });
  it.each(['running', 'failed', 'partial', 'needs-connection'] as const)('never hides a %s scheduled outcome', status => {
    expect(groupScheduledSpaces(spaces, [scheduledSkill(status)], new Set()).history).toEqual([]);
  });
  it('does not hide a space with an active session, pending approval, failure, or focus', () => {
    expect(groupScheduledSpaces(spaces, [scheduledSkill()], new Set(['older'])).history).toEqual([]);
  });
  it('does not guess provenance for legacy schedules or lastRun-only data', () => {
    const skill = scheduledSkill();
    expect(groupScheduledSpaces(spaces, [{ ...skill, schedule_details: { ...skill.schedule_details!, output: 'legacy' } }], new Set()).history).toEqual([]);
    expect(groupScheduledSpaces(spaces, [{ ...skill, schedule_runs: undefined }], new Set()).history).toEqual([]);
  });
});

const page = (items: SpaceSummary[]) => ({ items, total: items.length, nextCursor: null, counts: { open: items.length, closed: 0 } });
const agentPage = (items: AgentListAllItem[]) => ({
  items, total: items.length, nextCursor: null, counts: { running: 0, waiting: 0, completed: 0, failed: 0 },
});
function worker(agentId: string, spaceId: string, status: AgentListAllItem['status']): AgentListAllItem {
  return {
    agentId, spaceId, status, sessionId: agentId, summary: '', selectedText: 'Compare venues', source: 'sdk',
    createdAt: '', pendingApprovalId: null, pendingPermissionKind: null, pendingIntention: null, pendingPath: null,
    personaHandle: null, yoloMode: false, sandboxed: false, quotedText: '', runLocation: 'local',
    anchor: { quote: '', prefix: '', suffix: '' },
  };
}

let host: HTMLDivElement;
let root: Root;
let actions: SpacesListActions;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  spaceStore.reset();
  spaceStore.setPage(page(spaces));
  skillStore.setSkills([scheduledSkill()]);
  agentStore.reset();
  actions = {
    onOpen: vi.fn(), onToggleDone: vi.fn(), onDelete: vi.fn(), onFocus: vi.fn(),
    onSetDue: vi.fn(async () => null), onOpenReport: vi.fn(), onOpenWorker: vi.fn(),
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  spaceStore.reset();
  skillStore.reset();
  agentStore.reset();
  vi.unstubAllGlobals();
});
const show = () => act(() => root.render(<SpacesList actions={actions} />));
const row = (id: string) => host.querySelector<HTMLElement>(`[data-id="${id}"]`);
const button = (id: string, label: string) => row(id)!.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;

describe('SpacesList', () => {
  it('shows a complete 44-space list without paging bookkeeping', () => {
    spaceStore.setPage(page(Array.from({ length: 44 }, (_, i) => space(`Space ${i}`, null))));
    show();
    expect(row('Space 0')).not.toBeNull();
    expect(host.querySelector('nav')).toBeNull();
    expect(host.textContent).not.toMatch(/shown|total|Previous|Next/);
  });

  it('keeps earlier scheduled runs folded away, and in reach of the arrow keys', () => {
    show();
    expect(row('older')).toBeNull();
    const toggle = host.querySelector<HTMLButtonElement>('.schedule-history-toggle')!;
    expect(toggle.textContent).toContain('Missed messages: earlier runs (1)');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const visited: Array<string | null> = [];
    while (focusNextRow(host, 1)) visited.push(document.activeElement!.textContent);
    expect(visited).toEqual(['manual', 'newest', 'unrelated', toggle.textContent, 'older']);
    while (focusNextRow(host, -1));
    expect(document.activeElement?.textContent).toBe('manual');
  });

  it('shows everything a search found, finished or not', () => {
    spaceStore.setPage(page([...spaces, { ...space('finished', null), status: 'done' }]), 'offsite');
    show();
    expect(row('older')).not.toBeNull();
    expect(row('finished')).not.toBeNull();
    expect(host.querySelector('.schedule-history-toggle')).toBeNull();
  });

  it('folds away finished workers when there are many, but none that are at work', () => {
    const finished = ['a', 'b', 'c', 'd'].map(id => worker(id, 'manual', 'completed'));
    agentStore.setPage(agentPage([...finished, worker('busy', 'manual', 'running')]));
    show();
    const chips = () => [...row('manual')!.querySelectorAll<HTMLElement>('.mini-agent')].map(chip => chip.dataset.agentId ?? chip.textContent);
    expect(chips()).toEqual(['busy', 'a', 'b', '2 more']);
    act(() => row('manual')!.querySelector<HTMLButtonElement>('.mini-agent-more')!.click());
    expect(chips()).toEqual(['a', 'b', 'c', 'd', 'busy', 'Show fewer']);
    expect(actions.onOpen).not.toHaveBeenCalled();
  });

  it('keeps a space in view while one of its workers needs an answer', () => {
    agentStore.setPage(agentPage([worker('agent', 'older', 'running')]));
    agentStore.addPrompt({ kind: 'question', request: { agentId: 'agent', requestId: 'r', question: 'Which city?', spaceId: '__page__older/Venues' } });
    show();
    expect(row('older')!.textContent).toContain('needs you');
    expect(row('older')!.querySelector('.mini-agent')?.getAttribute('aria-label')).toBe('Worker, needs you: Compare venues');
    expect(host.querySelector('.schedule-history-toggle')).toBeNull();
  });

  it('runs a button without opening the space it belongs to', () => {
    agentStore.setPage(agentPage([worker('agent', 'manual', 'running')]));
    show();
    act(() => {
      button('manual', 'Done: manual').click();
      button('manual', 'Focus on this space').click();
      button('manual', 'Delete space').click();
      row('manual')!.querySelector<HTMLElement>('.mini-agent')!.click();
    });
    expect(actions.onToggleDone).toHaveBeenCalledExactlyOnceWith('manual');
    expect(actions.onFocus).toHaveBeenCalledExactlyOnceWith('manual');
    expect(actions.onDelete).toHaveBeenCalledExactlyOnceWith('manual');
    expect(actions.onOpenWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'agent' }));
    expect(actions.onOpen).not.toHaveBeenCalled();
    act(() => row('manual')!.querySelector<HTMLElement>('[data-row-open]')!.click());
    expect(actions.onOpen).toHaveBeenCalledExactlyOnceWith('manual');
  });
});

describe('due dates', () => {
  const field = () => host.querySelector<HTMLInputElement>('.due-editor input');
  const submit = (text: string) => act(async () => {
    field()!.value = text;
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

  it('keeps the field open with the reason when the date made no sense', async () => {
    vi.mocked(actions.onSetDue).mockResolvedValueOnce("whim couldn't tell which day that is.");
    show();
    act(() => button('manual', 'Set a due date').click());
    await submit('blursday');
    expect(host.querySelector('.due-hint')?.textContent).toBe("whim couldn't tell which day that is.");
    await submit('Friday');
    expect(actions.onSetDue).toHaveBeenLastCalledWith('manual', 'Friday');
    expect(field()).toBeNull();
    expect(actions.onOpen).not.toHaveBeenCalled();
  });

  it('gives up on Escape, back on the row, without the key closing anything else', () => {
    const behind = vi.fn();
    document.addEventListener('keydown', behind);
    spaceStore.setPage(page([{ ...space('manual'), due_at: 'someday' }]));
    show();
    act(() => row('manual')!.querySelector<HTMLElement>('.due-badge')!.click());
    expect(field()!.value).toBe('someday');
    act(() => { field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(field()).toBeNull();
    expect(document.activeElement?.textContent).toBe('manual');
    expect(actions.onSetDue).not.toHaveBeenCalled();
    expect(behind).not.toHaveBeenCalled();
    document.removeEventListener('keydown', behind);
  });
});
