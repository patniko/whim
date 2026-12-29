import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { writeFileAtomic } from '../atomic-file';
import { syncDirectory } from '../persistence-snapshot';
import { notifyAllWindows } from '../notify';
import type { Skill, SkillScheduleFrequency } from '../../shared/types';
import type { ScheduleOptions, ScheduledRun, ScheduledRunStatus, SkillSchedule } from '../../shared/skill-schedule';

const FREQUENCIES: SkillScheduleFrequency[] = ['daily', 'weekdays', 'weekly', 'biweekly', 'monthly'];
const STATUSES: ScheduledRunStatus[] = ['running', 'ready', 'empty', 'partial', 'needs-connection', 'failed'];
const DAY_MS = 86_400_000;
/** Longer than any real wait for a retry, so a wait beyond it means the clock was set back. */
const MAX_RETRY_WAIT_MS = 10 * 60_000;
const MAX_RUNS = 100;

type StoredSchedule = Omit<SkillSchedule, 'lastRun' | 'lastSuccessfulRun' | 'lastResultRun'>;
interface ScheduleRecord {
  schedule: StoredSchedule;
  anchorAt: string;
  /** Oldest first. */
  runs: ScheduledRun[];
}
interface ScheduleState {
  /** Whether schedules from before this file existed have been brought over. */
  imported: boolean;
  records: ScheduleRecord[];
}

export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function validateScheduleOptions(options: ScheduleOptions): void {
  if (!options || typeof options.timeZone !== 'string' || !options.timeZone || /^[+-]/.test(options.timeZone) ||
      typeof options.intent !== 'string' || !Array.isArray(options.readOnlyServers) ||
      options.readOnlyServers.some(name => typeof name !== 'string' || !name || name.includes('*')) ||
      (options.migrateToCanvas !== undefined && typeof options.migrateToCanvas !== 'boolean')) {
    throw new Error('invalid_schedule_options');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: options.timeZone }).format();
  } catch {
    throw new Error('invalid_time_zone');
  }
}

function validateTiming(frequency: SkillScheduleFrequency, time: string, day: number | null): void {
  if (!FREQUENCIES.includes(frequency)) throw new Error('invalid_frequency');
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('invalid_time');
  if (day !== null && (!Number.isInteger(day) || day < 0 || day > 6)) throw new Error('invalid_day');
}

function wallTime(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant);
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)!.value);
  return Date.UTC(value('year'), value('month') - 1, value('day'), value('hour'), value('minute'), value('second'));
}

/** DST: choose the earlier fold; shift nonexistent wall times forward by the gap. */
function resolveWallTime(wall: number, timeZone: string): number {
  const offsets = new Set([-36, 0, 36].map(hours => {
    const instant = wall + hours * 3_600_000;
    return wallTime(new Date(instant), timeZone) - instant;
  }));
  const candidates = [...offsets].map(offset => wall - offset).sort((a, b) => a - b);
  const exact = candidates.find(instant => wallTime(new Date(instant), timeZone) === wall);
  if (exact !== undefined) return exact;
  const shifted = candidates.filter(instant => wallTime(new Date(instant), timeZone) > wall)
    .sort((a, b) => wallTime(new Date(a), timeZone) - wallTime(new Date(b), timeZone))[0];
  if (shifted === undefined) throw new Error('Cannot resolve scheduled wall time');
  return shifted;
}

export interface NextRunOptions {
  timeZone?: string;
  /** Calendar anchor; for biweekly schedules this is an occurrence in the desired phase. */
  anchorAt?: string;
  after?: Date;
}

export function computeNextRunAt(
  frequency: SkillScheduleFrequency, time: string, day: number | null, options: NextRunOptions = {},
): string {
  validateTiming(frequency, time, day);
  const timeZone = options.timeZone ?? localTimeZone();
  const after = options.after ?? new Date();
  const anchor = new Date(wallTime(new Date(options.anchorAt ?? after.toISOString()), timeZone));
  const today = new Date(wallTime(after, timeZone));
  const [hours, minutes] = time.split(':').map(Number);
  const anchorDay = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate());
  let firstBiweekly = anchorDay;
  const targetDay = day ?? 1;
  if (frequency === 'biweekly') {
    while (new Date(firstBiweekly).getUTCDay() !== targetDay) firstBiweekly += DAY_MS;
    if (!options.anchorAt) {
      if (resolveWallTime(firstBiweekly + (hours * 60 + minutes) * 60_000, timeZone) <= after.getTime()) firstBiweekly += 7 * DAY_MS;
      if (resolveWallTime(firstBiweekly + (hours * 60 + minutes) * 60_000, timeZone) - after.getTime() < 7 * DAY_MS) firstBiweekly += 7 * DAY_MS;
    }
  }
  const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  for (let offset = 0; offset < 400; offset++) {
    const date = new Date(start + offset * DAY_MS);
    const weekday = date.getUTCDay();
    if (frequency === 'weekdays' && (weekday === 0 || weekday === 6)) continue;
    if (frequency === 'weekly' && weekday !== targetDay) continue;
    if (frequency === 'biweekly' && ((date.getTime() - firstBiweekly) % (14 * DAY_MS) !== 0 || date.getTime() < firstBiweekly)) continue;
    if (frequency === 'monthly') {
      const monthEnd = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
      if (date.getUTCDate() !== Math.min(anchor.getUTCDate(), monthEnd)) continue;
    }
    const candidate = resolveWallTime(date.getTime() + (hours * 60 + minutes) * 60_000, timeZone);
    if (candidate > after.getTime()) return new Date(candidate).toISOString();
  }
  throw new Error('Cannot calculate next scheduled occurrence');
}

/**
 * When a schedule is next due. A run that already happened doesn't come again
 * because the clock was set back a little. One dated by a clock that was wrong
 * by days is ignored, or the schedule would stop until that date.
 */
function nextOccurrence({ schedule, anchorAt, runs }: ScheduleRecord, now: Date): string {
  const last = Date.parse(runs[runs.length - 1]?.scheduledAt ?? '');
  const after = last > now.getTime() && last <= now.getTime() + DAY_MS ? new Date(last) : now;
  return computeNextRunAt(schedule.frequency, schedule.time, schedule.day, { timeZone: schedule.timeZone, anchorAt, after });
}

// ── Storage ──────────────────────────────────────────────

/** Schedules belong to one computer. `.whim/local` is never synced, so two computers can't both run them. */
function statePath(workspace: string): string {
  return path.join(workspace, '.whim', 'local', 'skill-schedules.json');
}

/** Where schedules lived up to 0.0.20. This file synced with the workspace. */
function sharedStatePath(workspace: string): string {
  return path.join(workspace, '.whim', 'skill-schedules.json');
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function isRun(run: ScheduledRun | null): run is ScheduledRun {
  return !!run && typeof run.id === 'string' && isDate(run.scheduledAt) && isDate(run.startedAt)
    && STATUSES.includes(run.status) && Number.isInteger(run.attempt);
}

/** Read one schedule. A damaged one is dropped, so it can't stop the others. */
function parseRecord(value: ScheduleRecord | null): ScheduleRecord | null {
  const { schedule, anchorAt, runs } = (value ?? {}) as Partial<ScheduleRecord>;
  try {
    if (!schedule || typeof schedule.id !== 'string' || typeof schedule.skillId !== 'string' || !schedule.skillId
      || !isDate(anchorAt) || !['canvas', 'legacy'].includes(schedule.output)) throw new Error('Incomplete schedule');
    validateTiming(schedule.frequency, schedule.time, schedule.day);
    validateScheduleOptions(schedule);
    const { id, skillId, frequency, time, day, timeZone, intent, readOnlyServers, output, createdAt, updatedAt } = schedule;
    return {
      schedule: {
        id, skillId, frequency, time, day, timeZone, intent, readOnlyServers, output, createdAt, updatedAt,
        enabled: schedule.enabled === true, nextRunAt: isDate(schedule.nextRunAt) ? schedule.nextRunAt : null,
      },
      anchorAt,
      runs: Array.isArray(runs) ? runs.filter(isRun) : [],
    };
  } catch (error) {
    console.error('[schedules] Skipped an unusable schedule:', error);
    return null;
  }
}

function parseState(text: string): ScheduleState | null {
  let value: { imported?: unknown; records?: unknown } | null;
  try { value = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(value?.records)) return null;
  const records = new Map<string, ScheduleRecord>();
  for (const record of value.records.map(parseRecord)) {
    if (record && !records.has(record.schedule.skillId)) records.set(record.schedule.skillId, record);
  }
  return { imported: value.imported === true, records: [...records.values()] };
}

function readIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

let damagedCopy: string | null = null;

function readState(workspace: string): ScheduleState {
  const file = statePath(workspace);
  const text = readIfPresent(file);
  if (text !== null) {
    const state = parseState(text);
    if (state) return state;
    damagedCopy = file.replace(/\.json$/, `.damaged-${Date.now()}.json`);
    fs.renameSync(file, damagedCopy);
    const empty = { imported: true, records: [] };
    writeState(workspace, empty);
    return empty;
  }
  // A sync conflict left both versions of this one-line file in it. Take the first that reads.
  const shared = readIfPresent(sharedStatePath(workspace))?.split('\n').map(parseState).find(state => state !== null);
  return { imported: false, records: shared?.records ?? [] };
}

function writeState(workspace: string, state: ScheduleState): void {
  const file = statePath(workspace);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const records = state.records.map(({ schedule, anchorAt, runs }) => {
    const success = findLast(runs, 'ready', 'empty');
    return { schedule, anchorAt, runs: runs.filter((run, index) => index >= runs.length - MAX_RUNS || run === success) };
  });
  writeFileAtomic(file, JSON.stringify({ version: 1, imported: state.imported, records }));
  syncDirectory(path.dirname(file));
  notifyAllWindows('skills:changed');
}

function findLast(runs: ScheduledRun[], ...statuses: ScheduledRunStatus[]): ScheduledRun | undefined {
  return [...runs].reverse().find(run => statuses.includes(run.status));
}

function toSchedule({ schedule, runs }: ScheduleRecord): SkillSchedule {
  return {
    ...schedule,
    lastRun: runs[runs.length - 1],
    lastSuccessfulRun: findLast(runs, 'ready', 'empty'),
    lastResultRun: findLast(runs, 'ready', 'empty', 'partial'),
  };
}

// ── Schedules ────────────────────────────────────────────

export function getSkillSchedule(workspace: string, skillId: string): SkillSchedule | null {
  const record = readState(workspace).records.find(({ schedule }) => schedule.skillId === skillId);
  return record ? toSchedule(record) : null;
}

export function listSkillSchedules(workspace: string): (SkillSchedule & { runs: ScheduledRun[] })[] {
  return readState(workspace).records.map(record => ({ ...toSchedule(record), runs: record.runs }));
}

function newRecord(skillId: string, frequency: SkillScheduleFrequency, time: string, day: number | null, options: ScheduleOptions): ScheduleRecord {
  const now = new Date().toISOString();
  const nextRunAt = computeNextRunAt(frequency, time, day, { timeZone: options.timeZone });
  return {
    schedule: {
      id: randomUUID(), skillId, frequency, time, day,
      timeZone: options.timeZone, intent: options.intent, readOnlyServers: [...new Set(options.readOnlyServers)],
      enabled: true, output: 'canvas',
      createdAt: now, updatedAt: now,
      nextRunAt,
    },
    anchorAt: frequency === 'biweekly' ? nextRunAt : now,
    runs: [],
  };
}

export function saveSkillSchedule(
  workspace: string, skillId: string, frequency: SkillScheduleFrequency, time: string,
  day: number | null, options: ScheduleOptions,
): SkillSchedule {
  validateTiming(frequency, time, day);
  validateScheduleOptions(options);
  const state = readState(workspace);
  let record = state.records.find(({ schedule }) => schedule.skillId === skillId);
  if (!record) {
    record = newRecord(skillId, frequency, time, day, options);
    state.records.push(record);
  } else {
    const { schedule } = record;
    const useCanvas = !schedule.enabled || options.migrateToCanvas === true;
    if (useCanvas && schedule.output === 'legacy' && record.runs.some(run => run.status === 'running')) {
      throw new Error('run_in_progress');
    }
    if (!schedule.enabled || schedule.frequency !== frequency) {
      record.anchorAt = frequency === 'biweekly'
        ? computeNextRunAt(frequency, time, day, { timeZone: options.timeZone })
        : new Date().toISOString();
    } else if (schedule.timeZone !== options.timeZone) {
      record.anchorAt = new Date(resolveWallTime(
        wallTime(new Date(record.anchorAt), schedule.timeZone), options.timeZone,
      )).toISOString();
    }
    Object.assign(schedule, {
      frequency, time, day, timeZone: options.timeZone, intent: options.intent,
      readOnlyServers: [...new Set(options.readOnlyServers)], enabled: true,
      output: useCanvas ? 'canvas' : schedule.output,
      updatedAt: new Date().toISOString(),
    });
    schedule.nextRunAt = nextOccurrence(record, new Date());
  }
  writeState(workspace, state);
  return toSchedule(record);
}

/**
 * Bring over schedules from before they were kept per computer: those in the
 * file that used to sync, and those whim 0.0.19 and older ran from settings in
 * SKILL.md. Those settings only count for a skill whim was already running on
 * this computer. Otherwise a skill file from someone else could start itself.
 *
 * Returns where a damaged schedules file was set aside, if there was one.
 */
export function importSkillSchedules(workspace: string, skills: Skill[]): string | null {
  const state = readState(workspace);
  if (!state.imported) {
    for (const skill of skills) {
      if (!skill.schedule || !skill.next_run_at || state.records.some(({ schedule }) => schedule.skillId === skill.id)) continue;
      try {
        const record = newRecord(skill.id, skill.schedule, skill.schedule_time ?? '09:00', skill.schedule_day, {
          timeZone: localTimeZone(), intent: '', readOnlyServers: [],
        });
        record.schedule.output = 'legacy';
        record.schedule.nextRunAt = skill.next_run_at;
        if (skill.schedule === 'biweekly') record.anchorAt = skill.next_run_at;
        state.records.push(record);
      } catch (error) {
        console.error(`[schedules] Could not bring over the schedule for ${skill.id}:`, error);
      }
    }
    writeState(workspace, { ...state, imported: true });
  }
  fs.rmSync(sharedStatePath(workspace), { force: true });
  const copy = damagedCopy;
  damagedCopy = null;
  return copy;
}

export function clearSkillSchedule(workspace: string, skillId: string): void {
  const state = readState(workspace);
  const record = state.records.find(({ schedule }) => schedule.skillId === skillId);
  if (!record) return;
  record.schedule.enabled = false;
  record.schedule.nextRunAt = null;
  record.schedule.updatedAt = new Date().toISOString();
  for (const run of record.runs) delete run.retryAt;
  writeState(workspace, state);
}

/** Drop a deleted skill's schedule and history, so a new skill in the same folder doesn't inherit them. */
export function deleteSkillSchedule(workspace: string, skillId: string): void {
  const state = readState(workspace);
  const records = state.records.filter(({ schedule }) => schedule.skillId !== skillId);
  if (records.length !== state.records.length) writeState(workspace, { ...state, records });
}

// ── Runs ─────────────────────────────────────────────────

/** Start the run that is due, if there is one. */
export function claimScheduledRun(
  workspace: string, scheduleId: string, now = new Date(),
): { schedule: SkillSchedule; run: ScheduledRun } | null {
  const state = readState(workspace);
  const record = state.records.find(({ schedule }) => schedule.id === scheduleId);
  if (!record?.schedule.enabled || record.runs.some(run => run.status === 'running')) return null;
  const { schedule, runs } = record;

  const next = nextOccurrence(record, now);
  // A time saved while the clock was ahead can be far away once the clock is right.
  const corrected = !schedule.nextRunAt || schedule.nextRunAt > next;
  if (corrected) schedule.nextRunAt = next;

  const previous = runs[runs.length - 1];
  const wait = previous?.retryAt ? Date.parse(previous.retryAt) - now.getTime() : null;
  const retry = wait !== null && (wait <= 0 || wait > MAX_RETRY_WAIT_MS);
  if (!retry && (wait !== null || schedule.nextRunAt! > now.toISOString())) {
    if (corrected) writeState(workspace, state);
    return null;
  }
  const run: ScheduledRun = {
    id: randomUUID(), scheduledAt: retry ? previous.scheduledAt : schedule.nextRunAt!,
    startedAt: now.toISOString(), status: 'running', attempt: retry ? previous.attempt + 1 : 1,
    // Another attempt continues in the space the first one made.
    ...(retry && previous.spaceId ? { spaceId: previous.spaceId } : {}),
  };
  for (const earlier of runs) delete earlier.retryAt;
  runs.push(run);
  schedule.nextRunAt = nextOccurrence(record, now);
  writeState(workspace, state);
  return { schedule: toSchedule(record), run };
}

/** Change a run in place. The schedule may be gone by now, because its skill was deleted. */
function updateRun<T>(workspace: string, scheduleId: string, runId: string, update: (run: ScheduledRun, record: ScheduleRecord) => T): T | undefined {
  const state = readState(workspace);
  const record = state.records.find(({ schedule }) => schedule.id === scheduleId);
  const run = record?.runs.find(({ id }) => id === runId);
  if (!record || !run) return undefined;
  const result = update(run, record);
  if (result !== undefined) writeState(workspace, state);
  return result;
}

/** Completion can race the awaited launch, so this attaches identity without touching the status. */
export function recordScheduledRunLaunch(workspace: string, scheduleId: string, runId: string, launch: { spaceId: string; agentId?: string }): void {
  updateRun(workspace, scheduleId, runId, run => Object.assign(run, launch));
}

export function completeScheduledRun(
  workspace: string, scheduleId: string, runId: string,
  result: { status: Exclude<ScheduledRunStatus, 'running'>; summary: string; spaceId?: string },
): void {
  updateRun(workspace, scheduleId, runId, run => run.status === 'running'
    ? Object.assign(run, result, { completedAt: new Date().toISOString() })
    : undefined);
}

/**
 * Record that a run failed. The same occurrence is tried again until it has had
 * `attempts` goes. Returns what happens next, or undefined when the run was
 * already settled and someone else has reported it.
 */
export function failScheduledRun(
  workspace: string, scheduleId: string, runId: string, summary: string, attempts = 1,
): 'retry' | 'failed' | undefined {
  return updateRun(workspace, scheduleId, runId, (run, { schedule }) => {
    if (run.status !== 'running') return undefined;
    const now = Date.now();
    Object.assign(run, { status: 'failed', summary, completedAt: new Date(now).toISOString() });
    if (!schedule.enabled || run.attempt >= attempts) return 'failed';
    run.retryAt = new Date(now + 60_000 * run.attempt).toISOString();
    return 'retry';
  });
}
