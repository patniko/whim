import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Skill } from '../../shared/types';
import {
  claimScheduledRun, completeScheduledRun, getSkillSchedule, importSkillSchedules,
} from '../services/skill-schedule-store';
import { notifyAllWindows } from '../notify';
import { invokeSkill } from '../skill-invocation';
import { registerSkillHandlers } from './skill-handlers';

let workspace = '';
let skill: Skill;
let servers: Record<string, { command: string; env: Record<string, string> }> = {};
const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));
vi.mock('./registry', () => ({
  registerIpcHandler: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
}));
vi.mock('electron', () => ({ shell: { openPath: vi.fn() } }));
vi.mock('../config', () => ({ getConfigValue: () => workspace }));
vi.mock('../notify', () => ({ notifyAllWindows: vi.fn() }));
vi.mock('../mcp', () => ({ getAllMcpServers: () => servers }));
vi.mock('../skill-watcher', () => ({ getSkillsDir: (root: string) => path.join(root, '.agents', 'skills') }));
vi.mock('../emoji-picker', () => ({ pickEmoji: () => '' }));
vi.mock('../skill-invocation', () => ({ invokeSkill: vi.fn() }));
vi.mock('../storage', async () => ({
  ...(await import('../storage-skills')),
  readDocument: (await import('../storage-documents')).readDocument,
  writeDocument: (await import('../storage-documents')).writeDocument,
  ...(await import('../workspace')),
  ...(await import('../services/skill-schedule-store')),
  ...(await import('../canvas/artifact-store')),
  documentMatches: (await import('../storage-documents')).documentMatches,
  getStorageGeneration: () => 0,
  withWorkspaceContext: (run: () => unknown) => run(),
  withStorageGeneration: (_generation: number, run: () => unknown) => run(),

  ...await import('../services/skill-schedule-store'),
  isInitialized: () => true,
  listSkills: () => [skill],
  getSkill: (id: string) => id === skill.id ? skill : null,
  upsertSkill: vi.fn(),
  removeSkill: vi.fn(),
}));

async function call(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Handler not registered: ${channel}`);
  return handler({}, ...args);
}

const options = { timeZone: 'America/New_York', intent: 'Find follow-ups', readOnlyServers: ['github'] };
const importLegacy = () => importSkillSchedules(workspace, [
  { ...skill, schedule: 'daily', schedule_time: '09:00', next_run_at: '2024-01-02T09:00:00.000Z' },
]);
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-schedule-ipc-'));
  const folder = '.agents/skills/triage';
  fs.mkdirSync(path.join(workspace, folder), { recursive: true });
  const filePath = path.join(workspace, folder, 'SKILL.md');
  fs.writeFileSync(filePath, '---\nname: Triage\ncanvas: true\nspace_mode: reuse\n---\nReusable skill instructions.\n');
  skill = {
    id: 'triage', name: 'Triage', description: '', emoji: '', folder, filePath,
    schedule: null, schedule_time: null, schedule_day: null, next_run_at: null, last_run_at: null,
    created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
  };
  servers = { github: { command: 'secret executable', env: { TOKEN: 'never disclose' } } };
  handlers.clear();
  vi.clearAllMocks();
  registerSkillHandlers();
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('skill files', () => {
  const authored = '\uFEFF---\r\n# owner: dana\r\nname: Triage\r\nversion: 1.10\r\nupdated: 2026-01-05\r\nlicense:\r\n---\r\n# Steps\r\n';

  it('leaves the file alone when only its text is saved', async () => {
    fs.writeFileSync(skill.filePath, authored);
    const { frontmatter, body } = await call('skill:read', skill.id) as { frontmatter: Record<string, unknown>; body: string };
    expect(frontmatter).toMatchObject({ name: 'Triage' });
    await call('skill:write', skill.id, frontmatter, body);
    expect(fs.readFileSync(skill.filePath, 'utf8')).toBe(authored);
    await call('skill:write', skill.id, frontmatter, `${body}Ask first.\r\n`);
    expect(fs.readFileSync(skill.filePath, 'utf8')).toBe(`${authored}Ask first.\r\n`);
  });

  it('saves text without repeating settings whim cannot read', async () => {
    const broken = '---\nname: Triage\ndescription: Use when: asked\n---\nSteps.\n';
    fs.writeFileSync(skill.filePath, broken);
    const { frontmatter, body } = await call('skill:read', skill.id) as { frontmatter: Record<string, unknown>; body: string };
    await call('skill:write', skill.id, frontmatter, `${body}Ask first.\n`);
    expect(fs.readFileSync(skill.filePath, 'utf8')).toBe(`${broken}Ask first.\n`);
  });

  it('keeps the skill and its schedule when its folder cannot be deleted', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    await call('skill:set-schedule', skill.id, 'daily', '09:00', null, options);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); });
    expect(await call('skill:delete', skill.id)).toEqual({ error: 'delete_failed', message: expect.stringContaining('couldn\'t delete') });
    expect(fs.existsSync(skill.filePath)).toBe(true);
    expect(getSkillSchedule(workspace, skill.id)?.enabled).toBe(true);
    expect(await call('skill:delete', skill.id)).toEqual({ success: true });
    expect(fs.readdirSync(path.join(workspace, '.agents', 'skills'))).toEqual([]);
    expect(getSkillSchedule(workspace, skill.id)).toBeNull();
  });

  it('offers a schedule the file suggests until the user makes a choice', async () => {
    fs.writeFileSync(skill.filePath, '---\nname: Triage\nschedule: weekdays\nschedule_time: 08:30\n---\nOriginal.\n');
    const suggested = { frequency: 'weekdays', time: '08:30', day: null };
    expect(await call('skill:list')).toMatchObject([{ schedule: null, suggested_schedule: suggested }]);
    await call('skill:set-schedule', skill.id, 'daily', '09:00', null, options);
    await call('skill:clear-schedule', skill.id);
    const [listed] = await call('skill:list') as Skill[];
    expect(listed).toMatchObject({ schedule: null, next_run_at: null });
    expect(listed.suggested_schedule).toBeUndefined();
  });
});

describe('skill schedule IPC', () => {
  it('exposes only exact durable canvas runs, including after clearing, without inferring manual spaces', async () => {
    vi.useFakeTimers();
    await call('skill:set-schedule', skill.id, 'daily', '09:00', null, options);
    const schedule = getSkillSchedule(workspace, skill.id)!;
    vi.setSystemTime(new Date(schedule.nextRunAt!));
    const { run } = claimScheduledRun(workspace, schedule.id)!;
    completeScheduledRun(workspace, schedule.id, run.id, { status: 'ready', summary: 'Found follow-ups', spaceId: 'scheduled-space' });
    await call('skill:invoke', { skillId: skill.id, run: true, source: 'api' });
    expect(await call('skill:list')).toMatchObject([{
      schedule_runs: [{ id: run.id, scheduledAt: run.scheduledAt, spaceId: 'scheduled-space' }],
    }]);
    await call('skill:clear-schedule', skill.id);
    const listed = await call('skill:list') as Skill[];
    expect(listed[0].schedule_runs).toHaveLength(1);
    expect(listed[0].schedule_runs?.[0].id).toBe(run.id);
  });

  it('does not attach canvas grouping metadata to legacy schedules', async () => {
    importLegacy();
    const listed = await call('skill:list') as Skill[];
    expect(listed[0].schedule_details?.output).toBe('legacy');
    expect(listed[0]).not.toHaveProperty('schedule_runs');
  });

  it('whitelists public invocation fields and strips injected schedule authority', async () => {
    await call('skill:invoke', {
      skillId: skill.id, intent: 'Review changes', run: true, preferredAgent: null, source: 'api',
      scheduledRun: { scheduleId: 'forged', runId: 'forged', readOnlyServers: ['*'], output: 'legacy' },
      readOnlyServers: ['*'], authorizedSources: ['*'], manual: false,
    });
    expect(invokeSkill).toHaveBeenCalledExactlyOnceWith({
      skillId: skill.id, intent: 'Review changes', run: true, preferredAgent: null, source: 'api',
    });
  });

  it('rejects forged schedule provenance instead of bypassing saved manual preview policy', async () => {
    expect(await call('skill:invoke', { skillId: skill.id, run: true, source: 'schedule' }))
      .toEqual({ error: 'invalid_source' });
    expect(invokeSkill).not.toHaveBeenCalled();
  });

  it.each([null, {}, { skillId: 'triage', run: 'true' }, { skillId: 'triage', intent: {} }])(
    'rejects malformed public invocation input', async input => {
      expect(await call('skill:invoke', input)).toEqual({ error: 'invalid_invocation' });
      expect(invokeSkill).not.toHaveBeenCalled();
    },
  );

  it('sets and clears separate durable state without mutating SKILL.md', async () => {
    const before = fs.readFileSync(skill.filePath, 'utf8');
    expect(await call('skill:set-schedule', skill.id, 'daily', '09:00', null, options)).toMatchObject({
      schedule: 'daily', schedule_time: '09:00',
      schedule_details: { output: 'canvas', enabled: true, ...options },
    });
    expect(fs.readFileSync(skill.filePath, 'utf8')).toBe(before);
    expect(await call('skill:list')).toMatchObject([{ next_run_at: getSkillSchedule(workspace, skill.id)?.nextRunAt }]);
    expect(await call('skill:clear-schedule', skill.id)).toEqual({ success: true });
    expect(fs.readFileSync(skill.filePath, 'utf8')).toBe(before);
    expect(getSkillSchedule(workspace, skill.id)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(notifyAllWindows).toHaveBeenCalledWith('skills:changed');
  });

  it('defaults new no-options calls to local time with empty intent and sources', async () => {
    await call('skill:set-schedule', skill.id, 'daily', '09:00', null);
    expect(getSkillSchedule(workspace, skill.id)).toMatchObject({
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, intent: '', readOnlyServers: [], output: 'canvas',
    });
  });

  it('only returns configured source names, never configuration or credentials', async () => {
    expect(await call('skill:schedule-sources')).toEqual([{ name: 'github' }]);
    expect(JSON.stringify(await call('skill:schedule-sources'))).not.toContain('TOKEN');
  });

  it('requires explicit migration for enabled legacy schedules', async () => {
    importLegacy();
    expect(await call('skill:set-schedule', skill.id, 'daily', '10:00', null, options))
      .toMatchObject({ canvas: true, schedule_details: { output: 'legacy', ...options } });
    expect(await call('skill:set-schedule', skill.id, 'daily', '10:00', null, { ...options, migrateToCanvas: true }))
      .toMatchObject({ canvas: true, schedule_details: { output: 'canvas' } });
  });

  it('recreates a cleared legacy schedule as canvas with fresh defaults and source consent', async () => {
    importLegacy();
    await call('skill:set-schedule', skill.id, 'daily', '09:00', null, options);
    await call('skill:clear-schedule', skill.id);
    servers = {};
    expect(await call('skill:set-schedule', skill.id, 'daily', '10:00', null, options))
      .toMatchObject({ error: 'invalid_read_only_servers' });
    expect(await call('skill:set-schedule', skill.id, 'daily', '10:00', null))
      .toMatchObject({ schedule_details: {
        output: 'canvas', intent: '', readOnlyServers: [], timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      } });
  });

  it.each(['*', 'github*', 'GitHub', 'unknown'])('rejects unauthorized source %s', async name => {
    expect(await call('skill:set-schedule', skill.id, 'daily', '09:00', null, { ...options, readOnlyServers: [name] })).toMatchObject({
      error: expect.any(String),
    });
    expect(getSkillSchedule(workspace, skill.id)).toBeNull();
  });

  it('allows retained disconnected sources and preserves options for old timing-only calls', async () => {
    await call('skill:set-schedule', skill.id, 'daily', '09:00', null, options);
    servers = {};
    expect(await call('skill:set-schedule', skill.id, 'daily', '10:00', null, options)).toMatchObject({ schedule: 'daily' });
    await call('skill:set-schedule', skill.id, 'daily', '11:00', null);
    expect(getSkillSchedule(workspace, skill.id)).toMatchObject(options);
  });

  it.each([
    [['daily', '09:00', null, { ...options, timeZone: 'Not/AZone' }], 'invalid_time_zone', 'doesn\'t know that time zone'],
    [['daily', '25:00', null, options], 'invalid_time', 'Enter a time'],
    [['weekly', '09:00', 9, options], 'invalid_day', 'Choose a weekday'],
    [['hourly', '09:00', null, options], 'invalid_frequency', 'Choose how often'],
  ])('explains what is wrong with %j without changing anything', async (args, error, message) => {
    expect(await call('skill:set-schedule', skill.id, ...args)).toEqual({ error, message: expect.stringContaining(message) });
    expect(getSkillSchedule(workspace, skill.id)).toBeNull();
  });

  it('explains that a running old schedule cannot change where it writes', async () => {
    importLegacy();
    claimScheduledRun(workspace, getSkillSchedule(workspace, skill.id)!.id);
    await call('skill:clear-schedule', skill.id);
    expect(await call('skill:set-schedule', skill.id, 'daily', '09:00', null, options))
      .toEqual({ error: 'run_in_progress', message: expect.stringContaining('This skill is running') });
  });
});
