import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Skill } from '../../shared/types';
import {
  claimScheduledRun, clearSkillSchedule, completeScheduledRun, computeNextRunAt, deleteSkillSchedule, failScheduledRun,
  getSkillSchedule, importSkillSchedules, listSkillSchedules, recordScheduledRunLaunch, saveSkillSchedule,
} from './skill-schedule-store';

vi.mock('../notify', () => ({ notifyAllWindows: vi.fn() }));
vi.mock('fs', async importOriginal => ({ ...await importOriginal<typeof import('fs')>() }));
let workspace: string;
let ownFile: string;
let sharedFile: string;
const options = { timeZone: 'America/New_York', intent: 'Find follow-ups', readOnlyServers: ['github'] };
const claim = (scheduleId: string) => claimScheduledRun(workspace, scheduleId)?.run;
const runsOf = (scheduleId: string) => listSkillSchedules(workspace).find(({ id }) => id === scheduleId)?.runs;
/** A skill the way 0.0.19 left it in the database, running from settings in SKILL.md. */
const oldSkill = {
  id: 'old', schedule: 'daily', schedule_time: '09:00', schedule_day: null, next_run_at: '2024-02-01T14:00:00.000Z',
} as Skill;
const importOld = () => {
  importSkillSchedules(workspace, [oldSkill]);
  return getSkillSchedule(workspace, 'old')!;
};
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-schedules-'));
  ownFile = path.join(workspace, '.whim', 'local', 'skill-schedules.json');
  sharedFile = path.join(workspace, '.whim', 'skill-schedules.json');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2024-01-31T18:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('durable skill schedules', () => {
  it('persists independent schedules and occurrence history across module reloads', async () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    expect(schedule.output).toBe('canvas');
    vi.setSystemTime(new Date(schedule.nextRunAt!));
    const run = claim(schedule.id)!;
    completeScheduledRun(workspace, schedule.id, run.id, { status: 'ready', summary: 'Two issues', spaceId: 'space' });
    vi.resetModules();
    const reloaded = await import('./skill-schedule-store');
    expect(reloaded.getSkillSchedule(workspace, 'triage')?.lastSuccessfulRun?.id).toBe(run.id);
    expect(reloaded.listSkillSchedules(workspace)[0].runs).toHaveLength(1);
    expect(reloaded.claimScheduledRun(workspace, schedule.id)).toBeNull();
  });

  it('catches up one overdue occurrence and skips the backlog', () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    vi.setSystemTime(new Date('2024-03-10T18:00:00Z'));
    const run = claim(schedule.id)!;
    expect(run.scheduledAt).toBe(schedule.nextRunAt);
    expect(getSkillSchedule(workspace, 'triage')?.nextRunAt).toBe('2024-03-11T13:00:00.000Z');
    expect(claim(schedule.id)).toBeUndefined();
    completeScheduledRun(workspace, schedule.id, run.id, { status: 'empty', summary: 'Nothing new' });
    expect(claim(schedule.id)).toBeUndefined();
  });

  it('does not repeat a run when the clock is set back and the schedule is edited', () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    const other = saveSkillSchedule(workspace, 'other', 'daily', '09:00', null, options);
    vi.setSystemTime(new Date('2024-02-01T14:00:20Z'));
    completeScheduledRun(workspace, schedule.id, claim(schedule.id)!.id, { status: 'ready', summary: 'Done' });
    vi.setSystemTime(new Date('2024-02-01T13:30:00Z'));
    saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, { ...options, intent: 'Edited' });
    vi.setSystemTime(new Date('2024-02-01T14:00:30Z'));
    expect(claim(schedule.id)).toBeUndefined();
    expect(claim(other.id)).toMatchObject({ status: 'running' });
    vi.setSystemTime(new Date('2024-02-02T14:00:00Z'));
    expect(claim(schedule.id)).toMatchObject({ scheduledAt: '2024-02-02T14:00:00.000Z' });
  });

  it('keeps running after a clock that was a year ahead is corrected', () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    vi.setSystemTime(new Date('2025-02-01T15:00:00Z'));
    failScheduledRun(workspace, schedule.id, claim(schedule.id)!.id, 'Interrupted', 3);
    vi.setSystemTime(new Date('2024-02-01T15:00:00Z'));
    completeScheduledRun(workspace, schedule.id, claim(schedule.id)!.id, { status: 'ready', summary: 'Retried' });
    expect(claim(schedule.id)).toBeUndefined();
    expect(getSkillSchedule(workspace, 'triage')?.nextRunAt).toBe('2024-02-02T14:00:00.000Z');
  });

  it('tells complete, partial and failed runs apart without overwriting an early completion', () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    const finish = (status: 'ready' | 'partial' | 'failed') => {
      vi.setSystemTime(new Date(getSkillSchedule(workspace, 'triage')!.nextRunAt!));
      const run = claim(schedule.id)!;
      completeScheduledRun(workspace, schedule.id, run.id, { status, summary: status });
      recordScheduledRunLaunch(workspace, schedule.id, run.id, { spaceId: `${status}-space`, agentId: 'a' });
    };
    (['ready', 'partial', 'failed'] as const).forEach(finish);
    expect(getSkillSchedule(workspace, 'triage')).toMatchObject({
      lastSuccessfulRun: { status: 'ready', spaceId: 'ready-space' },
      lastResultRun: { status: 'partial', spaceId: 'partial-space' },
      lastRun: { status: 'failed', spaceId: 'failed-space' },
    });
  });

  it('tries the same occurrence again in the same space, up to the given number of attempts', () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    vi.setSystemTime(new Date(schedule.nextRunAt!));
    for (let attempt = 1; attempt <= 3; attempt++) {
      const run = claim(schedule.id)!;
      expect(run).toMatchObject({ attempt, scheduledAt: schedule.nextRunAt });
      expect(run.spaceId).toBe(attempt === 1 ? undefined : 'first-space');
      recordScheduledRunLaunch(workspace, schedule.id, run.id, { spaceId: 'first-space' });
      expect(failScheduledRun(workspace, schedule.id, run.id, 'Could not launch', 3)).toBe(attempt < 3 ? 'retry' : 'failed');
      expect(claim(schedule.id)).toBeUndefined();
      vi.advanceTimersByTime(attempt * 60_000);
    }
    expect(claim(schedule.id)).toBeUndefined();
    expect(runsOf(schedule.id)).toHaveLength(3);
  });

  it('leaves a settled run alone', () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    vi.setSystemTime(new Date(schedule.nextRunAt!));
    const run = claim(schedule.id)!;
    completeScheduledRun(workspace, schedule.id, run.id, { status: 'failed', summary: 'Execution failed' });
    expect(failScheduledRun(workspace, schedule.id, run.id, 'Late launch failure', 3)).toBeUndefined();
    vi.advanceTimersByTime(300_000);
    expect(claim(schedule.id)).toBeUndefined();
  });

  it('advances to the future when a pending retry is recovered days later', () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    vi.setSystemTime(new Date(schedule.nextRunAt!));
    const first = claim(schedule.id)!;
    failScheduledRun(workspace, schedule.id, first.id, 'Interrupted', 2);
    vi.advanceTimersByTime(7 * 86_400_000);
    const retry = claim(schedule.id)!;
    expect(retry.scheduledAt).toBe(first.scheduledAt);
    completeScheduledRun(workspace, schedule.id, retry.id, { status: 'ready', summary: 'Caught up' });
    expect(claim(schedule.id)).toBeUndefined();
    expect(Date.parse(getSkillSchedule(workspace, 'triage')!.nextRunAt!)).toBeGreaterThan(Date.now());
  });

  it('keeps the old output through timing edits, and starts over on the canvas once removed', () => {
    const legacy = importOld();
    expect(legacy).toMatchObject({ enabled: true, output: 'legacy', nextRunAt: oldSkill.next_run_at });
    expect(saveSkillSchedule(workspace, 'old', 'weekly', '11:00', 2, options).output).toBe('legacy');
    vi.setSystemTime(new Date(getSkillSchedule(workspace, 'old')!.nextRunAt!));
    const run = claim(legacy.id)!;
    clearSkillSchedule(workspace, 'old');
    expect(() => saveSkillSchedule(workspace, 'old', 'daily', '12:00', null, options)).toThrow('run_in_progress');
    completeScheduledRun(workspace, legacy.id, run.id, { status: 'ready', summary: 'Old report', spaceId: 'old-space' });
    expect(saveSkillSchedule(workspace, 'old', 'daily', '12:00', null, options)).toMatchObject({ enabled: true, output: 'canvas' });
    expect(runsOf(legacy.id)).toMatchObject([{ id: run.id, spaceId: 'old-space', status: 'ready' }]);
  });

  it('explicitly migrates an enabled legacy schedule one-way without persisting the command flag', () => {
    importOld();
    expect(saveSkillSchedule(workspace, 'old', 'daily', '11:00', null, { ...options, migrateToCanvas: true }).output).toBe('canvas');
    expect(saveSkillSchedule(workspace, 'old', 'daily', '12:00', null, { ...options, migrateToCanvas: false }).output).toBe('canvas');
    expect(fs.readFileSync(ownFile, 'utf8')).not.toContain('migrateToCanvas');
  });

  it('forgets a deleted skill, even while its run is still finishing', () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    vi.setSystemTime(new Date(schedule.nextRunAt!));
    const run = claim(schedule.id)!;
    deleteSkillSchedule(workspace, 'triage');
    expect(() => completeScheduledRun(workspace, schedule.id, run.id, { status: 'ready', summary: 'Done' })).not.toThrow();
    expect(listSkillSchedules(workspace)).toEqual([]);
  });

  it('drops a damaged schedule without stopping the others', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    saveSkillSchedule(workspace, 'other', 'daily', '09:00', null, options);
    const state = JSON.parse(fs.readFileSync(ownFile, 'utf8'));
    state.records[0].schedule.time = '24:00';
    fs.writeFileSync(ownFile, JSON.stringify(state));
    expect(listSkillSchedules(workspace)).toMatchObject([{ skillId: 'other' }]);
  });

  it('sets an unreadable file aside and says where it is', () => {
    importOld();
    fs.writeFileSync(ownFile, '{broken');
    expect(listSkillSchedules(workspace)).toEqual([]);
    const copy = importSkillSchedules(workspace, [oldSkill])!;
    expect(fs.readFileSync(copy, 'utf8')).toBe('{broken');
    expect(listSkillSchedules(workspace)).toEqual([]);
    expect(importSkillSchedules(workspace, [oldSkill])).toBeNull();
  });

  it('preserves the previous snapshot if atomic publication fails', () => {
    saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, options);
    const original = fs.readFileSync(ownFile, 'utf8');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('publication failed'); });
    expect(() => clearSkillSchedule(workspace, 'triage')).toThrow('publication failed');
    expect(fs.readFileSync(ownFile, 'utf8')).toBe(original);
    expect(fs.readdirSync(path.dirname(ownFile))).toEqual(['skill-schedules.json']);
  });

  it('does not accept extra option properties as schedule identity or secret state', () => {
    const schedule = saveSkillSchedule(workspace, 'triage', 'daily', '09:00', null, {
      ...options, skillId: 'other', id: 'injected', secret: 'not schedule data',
    } as never);
    expect(schedule.skillId).toBe('triage');
    expect(schedule.id).not.toBe('injected');
    expect(JSON.stringify(schedule)).not.toContain('not schedule data');
  });
});

describe('schedules from before they were kept per computer', () => {
  /** What 0.0.20 wrote to the file that synced with the workspace. */
  const shared = (...skillIds: string[]) => {
    for (const id of skillIds) saveSkillSchedule(workspace, id, 'daily', '09:00', null, options);
    const { records } = JSON.parse(fs.readFileSync(ownFile, 'utf8'));
    fs.rmSync(path.dirname(ownFile), { recursive: true });
    return JSON.stringify({ version: 1, records });
  };

  it('moves them out of the synced file, once', () => {
    const [mine, synced] = [shared('triage'), shared('triage', 'other')];
    fs.writeFileSync(sharedFile, mine);
    expect(getSkillSchedule(workspace, 'triage')).toMatchObject({ enabled: true, ...options });
    importSkillSchedules(workspace, []);
    expect(fs.existsSync(sharedFile)).toBe(false);
    clearSkillSchedule(workspace, 'triage');

    fs.writeFileSync(sharedFile, synced);
    importSkillSchedules(workspace, []);
    expect(listSkillSchedules(workspace)).toMatchObject([{ skillId: 'triage', enabled: false }]);
  });

  it('reads a synced file that still has conflict markers in it', () => {
    const [ours, theirs] = [shared('triage'), shared('triage', 'other')];
    fs.writeFileSync(sharedFile, `<<<<<<< HEAD\n${ours}\n=======\n${theirs}\n>>>>>>> origin/master\n`);
    importSkillSchedules(workspace, []);
    expect(listSkillSchedules(workspace)).toMatchObject([{ skillId: 'triage', enabled: true }]);
  });

  it('never starts a schedule because a skill file asks for one', () => {
    importSkillSchedules(workspace, [{ ...oldSkill, next_run_at: null }]);
    expect(listSkillSchedules(workspace)).toEqual([]);
    importSkillSchedules(workspace, [oldSkill]);
    expect(listSkillSchedules(workspace)).toEqual([]);
  });
});

describe('anchored zone recurrences', () => {
  it('shifts a spring gap forward and selects the earlier fall fold once', () => {
    expect(computeNextRunAt('daily', '02:30', null, {
      timeZone: 'America/New_York', after: new Date('2024-03-10T05:00:00Z'),
    })).toBe('2024-03-10T07:30:00.000Z');
    expect(computeNextRunAt('daily', '01:30', null, {
      timeZone: 'America/New_York', after: new Date('2024-11-03T04:00:00Z'),
    })).toBe('2024-11-03T05:30:00.000Z');
    expect(computeNextRunAt('daily', '01:30', null, {
      timeZone: 'America/New_York', after: new Date('2024-11-03T05:45:00Z'),
    })).toBe('2024-11-04T06:30:00.000Z');
  });

  it('retains January 31 as the monthly anchor after February clamping', () => {
    const anchorAt = '2024-01-31T18:00:00Z';
    expect(computeNextRunAt('monthly', '09:00', null, {
      timeZone: 'America/New_York', anchorAt, after: new Date('2024-02-29T15:00:00Z'),
    })).toBe('2024-03-31T13:00:00.000Z');
  });

  it('preserves biweekly calendar phase across DST and delayed ticks', () => {
    expect(computeNextRunAt('biweekly', '09:00', 1, {
      timeZone: 'America/New_York', anchorAt: '2024-02-26T15:00:00Z',
      after: new Date('2024-03-12T15:00:00Z'),
    })).toBe('2024-03-25T13:00:00.000Z');
  });

  it('does not change biweekly phase when editing time across the original creation time', () => {
    vi.setSystemTime(new Date('2024-02-26T15:00:00Z'));
    const first = saveSkillSchedule(workspace, 'triage', 'biweekly', '09:00', 1, options);
    expect(first.nextRunAt).toBe('2024-03-11T13:00:00.000Z');
    const edited = saveSkillSchedule(workspace, 'triage', 'biweekly', '11:00', 1, options);
    expect(edited.nextRunAt).toBe('2024-03-11T15:00:00.000Z');
  });

  it('retains the monthly calendar anchor when changing zones', () => {
    vi.setSystemTime(new Date('2024-01-31T00:30:00Z'));
    saveSkillSchedule(workspace, 'triage', 'monthly', '09:00', null, { ...options, timeZone: 'UTC' });
    vi.setSystemTime(new Date('2024-01-31T12:00:00Z'));
    const edited = saveSkillSchedule(workspace, 'triage', 'monthly', '09:00', null, {
      ...options, timeZone: 'America/Los_Angeles',
    });
    expect(edited.nextRunAt).toBe('2024-01-31T17:00:00.000Z');
  });

  it('handles half-hour DST gaps', () => {
    expect(computeNextRunAt('daily', '02:15', null, {
      timeZone: 'Australia/Lord_Howe', after: new Date('2024-10-05T12:00:00Z'),
    })).toBe('2024-10-05T15:45:00.000Z');
  });
});
