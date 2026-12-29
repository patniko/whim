import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ScheduledInvocation, SkillSchedule } from '../shared/skill-schedule';

let workspace = '';
const spaces: any[] = [];
const skills = new Map<string, any>();
const launchCalls: any[] = [];
let savedSchedule: SkillSchedule | null = null;

vi.mock('./services/skill-schedule-store', () => ({
  getSkillSchedule: () => savedSchedule,
}));
vi.mock('./notify', () => ({ notifyAllWindows: vi.fn() }));

vi.mock('./config', () => ({
  getConfigValue: (key: string) => (key === 'workspace' ? workspace : undefined),
}));

vi.mock('./storage', async () => ({
  ...(await import('./workspace')),
  ...(await import('./services/skill-schedule-store')),
  ...(await import('./canvas/artifact-store')),
  readDocument: (await import('./storage-documents')).readDocument,
  writeDocument: async (input: import('./storage-documents').DocumentWrite) =>
    (await import('./storage-documents')).writeDocument({ ...input, spaceId: undefined }),
  getOpenWorkspace: () => workspace,
  prepareSpaceFolder: (_root: string, id: string) => spaces.find(space => space.id === id)?.folder ?? null,
  readSkillDocument: (await import('./storage-skills')).readSkillDocument,
  getStorageGeneration: () => 0,
  withWorkspaceContext: (run: () => unknown) => run(),
  withStorageGeneration: (_generation: number, run: () => unknown) => run(),

  createSpace: (input: any, skillId?: string) => {
    const space = { id: `space-${spaces.length + 1}`, description: input.body, source_skill_id: skillId, folder: null };
    spaces.push(space);
    return space;
  },
  assignSpaceFolder: (spaceId: string, folder: string) => {
    const space = spaces.find(s => s.id === spaceId);
    if (space) space.folder = folder;
  },
  getSkill: (id: string) => skills.get(id) ?? null,
  getSpace: (id: string) => spaces.find(s => s.id === id) ?? null,
  getLatestSpaceForSkill: (skillId: string) =>
    [...spaces].reverse().find(s => s.source_skill_id === skillId) ?? null,
  hasActiveAgentForSpace: () => false,
  updateCanvasContent: vi.fn(),
}));

vi.mock('./workspace', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./workspace')>()),
  createSpaceFolder: (root: string, spaceId: string, _description: string) => {
    fs.mkdirSync(path.join(root, spaceId), { recursive: true });
    return spaceId;
  },
  scheduleAutoCommit: vi.fn(),
}));

let launchResult: { agentId: string; sessionId: string } | { error: string };
vi.mock('./agent-service', () => ({
  launchDocumentAgent: (...args: any[]) => {
    launchCalls.push(args);
    return Promise.resolve(launchResult);
  },
}));

import { invokeSkill } from './skill-invocation';
import { parseFrontmatter } from '../shared/frontmatter';
import { WHIM_REPORT_CANVAS_ID } from './canvas/sdk-canvas-provider';

function addSkill(id: string, frontmatter: string): void {
  const dir = path.join(workspace, '.agents', 'skills', id);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'SKILL.md');
  fs.writeFileSync(filePath, `---\nname: ${id}\ndescription: test skill\n${frontmatter}\n---\n\nDo the thing.\n`);
  skills.set(id, { id, name: id, description: 'test skill', filePath });
}

function frontmatterOf(canvasContent: string): any {
  return parseFrontmatter<any>(canvasContent).frontmatter;
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-skill-invocation-'));
  spaces.length = 0;
  skills.clear();
  launchCalls.length = 0;
  launchResult = { agentId: 'agent-1', sessionId: 'session-1' };
  savedSchedule = null;
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('canvas opt-in', () => {
  it('leaves ordinary skills untouched, so no existing skill gains canvas tools', async () => {
    addSkill('plain', '');
    const result = await invokeSkill({ skillId: 'plain' }) as any;

    const fm = frontmatterOf(result.canvasContent);
    expect(fm.canvas_artifacts).toBeUndefined();
    expect(fm.instructions).not.toContain('Report artifact');
  });

  it('enables the built-in canvas for a skill that asks for one', async () => {
    addSkill('reporter', 'canvas: true');
    const result = await invokeSkill({ skillId: 'reporter' }) as any;

    expect(frontmatterOf(result.canvasContent).canvas_artifacts).toBe(WHIM_REPORT_CANVAS_ID);
  });

  it('carries a named canvas type through', async () => {
    addSkill('reporter', 'canvas: question-board');
    const result = await invokeSkill({ skillId: 'reporter' }) as any;

    expect(frontmatterOf(result.canvasContent).canvas_artifacts).toBe('question-board');
  });

  it('records an explicit opt-out rather than dropping it', async () => {
    addSkill('reporter', 'canvas: false');
    const result = await invokeSkill({ skillId: 'reporter' }) as any;

    expect(frontmatterOf(result.canvasContent).canvas_artifacts).toBe(false);
  });

  it('records the space mode a skill asked for', async () => {
    addSkill('reporter', 'canvas: true\nspace_mode: new');
    const result = await invokeSkill({ skillId: 'reporter' }) as any;

    expect(frontmatterOf(result.canvasContent).space_mode).toBe('new');
  });

  it('ignores an unrecognised space mode instead of persisting nonsense', async () => {
    addSkill('reporter', 'canvas: true\nspace_mode: sideways');
    const result = await invokeSkill({ skillId: 'reporter' }) as any;

    expect(frontmatterOf(result.canvasContent).space_mode).toBeUndefined();
  });
});

describe('the canvas contract', () => {
  it('tells the agent to publish, since registering a canvas does not make it use one', async () => {
    addSkill('reporter', 'canvas: true');
    const result = await invokeSkill({ skillId: 'reporter' }) as any;

    const instructions = frontmatterOf(result.canvasContent).instructions as string;
    expect(instructions).toContain('Report artifact (required)');
    expect(instructions).toContain('open_canvas');
    expect(instructions).toContain('publish');
  });

  it('names the two failure modes that would otherwise pass silently', async () => {
    addSkill('reporter', 'canvas: true');
    const result = await invokeSkill({ skillId: 'reporter' }) as any;

    const instructions = frontmatterOf(result.canvasContent).instructions as string;
    // An empty report and a failed publish both look identical to a run that
    // simply never produced anything.
    expect(instructions).toContain('If you found nothing, still publish a report');
    expect(instructions).toContain('If `publish` returns an error');
  });

  it('warns that networked assets will not render', async () => {
    addSkill('reporter', 'canvas: true');
    const result = await invokeSkill({ skillId: 'reporter' }) as any;

    expect(frontmatterOf(result.canvasContent).instructions).toContain('blocked when the report is displayed');
  });

  it('passes the same instructions to the agent that the document records', async () => {
    addSkill('reporter', 'canvas: true');
    const result = await invokeSkill({ skillId: 'reporter', run: true }) as any;

    const instructions = frontmatterOf(result.canvasContent).instructions as string;
    expect(launchCalls[0][3].promptOverride).toBe(instructions);
  });

  it('keeps the caller intent alongside the contract', async () => {
    addSkill('reporter', 'canvas: true');
    const result = await invokeSkill({ skillId: 'reporter', intent: 'focus on last week' }) as any;

    expect(frontmatterOf(result.canvasContent).instructions).toContain('focus on last week');
  });
});

describe('run provenance', () => {  it('stamps each occurrence, so a reused space can tell new output from old', async () => {
    addSkill('reporter', 'canvas: true');
    const first = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;
    const second = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;

    const firstRun = frontmatterOf(first.canvasContent).skill_invocation.run_id;
    const secondRun = frontmatterOf(second.canvasContent).skill_invocation.run_id;

    expect(firstRun).toBeTruthy();
    expect(secondRun).not.toBe(firstRun);
  });

  it('records that the scheduler started the run', async () => {
    addSkill('reporter', 'canvas: true');
    const result = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;

    expect(frontmatterOf(result.canvasContent).skill_invocation.source).toBe('schedule');
  });
});

describe('space reuse', () => {
  it('refreshes the skill\'s existing space instead of creating one per run', async () => {
    addSkill('reporter', 'canvas: true');
    const first = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;
    const second = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;

    expect(second.space.id).toBe(first.space.id);
    expect(spaces).toHaveLength(1);
  });

  it('creates a new space each run when the skill asks for one', async () => {
    addSkill('reporter', 'canvas: true\nspace_mode: new');
    const first = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;
    const second = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;

    expect(second.space.id).not.toBe(first.space.id);
    expect(spaces).toHaveLength(2);
  });

  it('leaves skills without canvases on the existing one-space-per-run behaviour', async () => {
    addSkill('plain', '');
    const first = await invokeSkill({ skillId: 'plain' }) as any;
    const second = await invokeSkill({ skillId: 'plain' }) as any;

    expect(second.space.id).not.toBe(first.space.id);
  });

  it('opts a non-canvas skill into reuse when it asks explicitly', async () => {
    addSkill('plain', 'space_mode: reuse');
    const first = await invokeSkill({ skillId: 'plain' }) as any;
    const second = await invokeSkill({ skillId: 'plain' }) as any;

    expect(second.space.id).toBe(first.space.id);
  });

  it('tells the refreshing run about the report already in the space', async () => {
    addSkill('reporter', 'canvas: true');
    const first = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;
    const spaceDir = path.join(workspace, first.space.folder);

    // Stand in for a previous run's published artifact.
    const artifactDir = path.join(spaceDir, 'reports', 'open-questions');
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(path.join(artifactDir, 'index.html'), '<h1>3 open questions</h1>');
    fs.writeFileSync(path.join(artifactDir, 'manifest.json'), JSON.stringify({
      artifactId: 'open-questions',
      spaceId: first.space.id,
      title: 'Open questions',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
      publishedAt: '2024-01-01T00:00:00.000Z',
    }));

    const second = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;
    const instructions = frontmatterOf(second.canvasContent).instructions as string;

    expect(instructions).toContain('Refreshing an existing report');
    expect(instructions).toContain('open-questions');
    expect(instructions).toContain('Publish to the same `artifactId`');
  });

  it('does not add refresh framing to a first run', async () => {
    addSkill('reporter', 'canvas: true');
    const result = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;

    expect(frontmatterOf(result.canvasContent).instructions).not.toContain('Refreshing an existing report');
  });
});

describe('concurrent invocation', () => {
  it('does not let two overlapping runs of one skill interleave', async () => {
    addSkill('reporter', 'canvas: true');

    // A schedule firing while the user runs the same skill by hand. Reuse asks
    // "which space should this run use?" and then writes canvas.md — steps that
    // must not interleave, or the second overwrites the first mid-setup.
    const [a, b] = await Promise.all([
      invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any,
      invokeSkill({ skillId: 'reporter', source: 'api' }) as any,
    ]);

    // Serialized, the second sees the space the first created and refreshes it.
    // Unserialized, both take the "first run ever" branch and create their own.
    expect(b.space.id).toBe(a.space.id);
  });

  it('still reuses one space when the runs do not overlap', async () => {
    addSkill('reporter', 'canvas: true');

    const first = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;
    const second = await invokeSkill({ skillId: 'reporter', source: 'schedule' }) as any;

    expect(second.space.id).toBe(first.space.id);
  });
});

  describe('scheduled results on the main canvas', () => {
    const occurrence: ScheduledInvocation = {
      scheduleId: 'schedule-1',
      runId: 'run-1',
      scheduledAt: '2026-09-07T16:00:00.000Z',
      timeZone: 'America/Los_Angeles',
      readOnlyServers: ['chat'],
    };

    it('creates a dated space with a linked, snapshotted skill and no report contract', async () => {
      addSkill('missed-messages', 'canvas: true\nspace_mode: reuse');
      const result = await invokeSkill({
        skillId: 'missed-messages', source: 'schedule', run: true, scheduledRun: occurrence,
      });
      if (!('space' in result)) throw new Error(result.error);
      const fm = frontmatterOf(result.canvasContent);
      expect(result.space.description).toBe('missed-messages - Sep 7, 2026');
      expect(fm.skills).toEqual(['missed-messages']);
      expect(fm.canvas_artifacts).toBe(false);
      expect(fm.space_mode).toBe('new');
      expect(fm.instructions).toContain('publish_scheduled_result');
      expect(fm.instructions).not.toContain('Report artifact (required)');
      expect(fm.skill_invocation).toMatchObject({
        schedule_id: 'schedule-1', run_id: 'run-1', instruction_snapshot: 'skill-instructions.md',
      });
      const snapshot = path.join(workspace, result.space.folder!, 'skill-instructions.md');
      expect(fs.readFileSync(snapshot, 'utf-8')).toBe(fs.readFileSync(skills.get('missed-messages').filePath, 'utf-8'));
      expect(launchCalls[0][3].scheduledRun).toEqual(occurrence);
    });

    it('creates a fresh occurrence without losing yesterday\'s follow-up decisions', async () => {
      addSkill('missed-messages', 'canvas: true\nspace_mode: reuse');
      const first = await invokeSkill({ skillId: 'missed-messages', source: 'schedule', scheduledRun: occurrence });
      if (!('space' in first)) throw new Error(first.error);
      const previousPath = path.join(workspace, first.space.folder!, 'canvas.md');
      fs.appendFileSync(previousPath, '\n- [x] Replied to Dana [thread](https://chat.example/123)\n');
      const previous = fs.readFileSync(previousPath, 'utf-8');
      const second = await invokeSkill({
        skillId: 'missed-messages', source: 'schedule',
        scheduledRun: { ...occurrence, runId: 'run-2', previousSpaceId: first.space.id, lastSuccessfulAt: occurrence.scheduledAt },
      });
      if (!('space' in second)) throw new Error(second.error);
      expect(second.space.id).not.toBe(first.space.id);
      expect(fs.readFileSync(previousPath, 'utf-8')).toBe(previous);
      expect(frontmatterOf(second.canvasContent).instructions).toContain(previousPath);
      expect(frontmatterOf(second.canvasContent).instructions).toContain('checked-off or dismissed items');
    });

    const dailyMentions = (): SkillSchedule => ({
      id: 'schedule-1', skillId: 'missed-messages', frequency: 'daily', time: '09:00', day: null,
      timeZone: occurrence.timeZone, readOnlyServers: ['chat'], intent: 'Look for unanswered mentions',
      enabled: true, output: 'canvas', nextRunAt: occurrence.scheduledAt,
      createdAt: occurrence.scheduledAt, updatedAt: occurrence.scheduledAt,
    });

    it.each([
      { source: 'side-panel' as const, intent: 'What did Dana ask me yesterday?' },
      { source: 'skill-editor' as const },
    ])('treats a request from the $source as an ordinary run, whatever its schedule says', async input => {
      addSkill('missed-messages', '');
      savedSchedule = dailyMentions();
      const result = await invokeSkill({ skillId: 'missed-messages', run: true, ...input });
      if (!('space' in result)) throw new Error(result.error);
      expect(launchCalls[0][3].scheduledRun).toBeUndefined();
      expect(frontmatterOf(result.canvasContent).instructions).not.toContain('unattended');
      expect(frontmatterOf(result.canvasContent).instructions).not.toContain('Look for unanswered mentions');
    });

    it('continues in the space an earlier attempt made', async () => {
      addSkill('missed-messages', '');
      const start = (scheduledRun: ScheduledInvocation) =>
        invokeSkill({ skillId: 'missed-messages', source: 'schedule', run: true, scheduledRun }) as Promise<any>;
      launchResult = { error: 'No network' };
      const first = await start(occurrence);
      expect(first).toMatchObject({ error: 'No network' });
      expect(fs.readFileSync(path.join(workspace, first.space.folder, 'canvas.md'), 'utf-8')).toBe(first.canvasContent);
      launchResult = { agentId: 'agent-1', sessionId: 'session-1' };
      const second = await start({ ...occurrence, runId: 'run-2', spaceId: first.space.id });
      expect(second.space.id).toBe(first.space.id);
      expect(frontmatterOf(second.canvasContent).skill_invocation.run_id).toBe('run-2');
      expect(spaces).toHaveLength(1);
    });

    it('explains in its space why a run the user started could not begin', async () => {
      addSkill('missed-messages', '');
      savedSchedule = dailyMentions();
      launchResult = { error: 'No network' };
      const result = await invokeSkill({ skillId: 'missed-messages', run: true, source: 'skill-card' }) as any;
      expect(fs.readFileSync(path.join(workspace, result.space.folder, 'canvas.md'), 'utf-8')).toContain('**Failed**: No network');
    });

    it('uses the saved schedule for Run now without consuming its occurrence', async () => {
      addSkill('missed-messages', '');
      savedSchedule = dailyMentions();
      const before = structuredClone(savedSchedule);
      const result = await invokeSkill({ skillId: 'missed-messages', run: true, source: 'skill-card' });
      if (!('space' in result)) throw new Error(result.error);
      expect(launchCalls[0][3].scheduledRun.manual).toBe(true);
      expect(frontmatterOf(result.canvasContent).instructions).toContain('Look for unanswered mentions');
      expect(savedSchedule).toEqual(before);
    });

    it('preserves the main canvas when an existing legacy schedule refreshes a report', async () => {
      addSkill('reporter', 'canvas: true\nspace_mode: reuse');
      const first = await invokeSkill({ skillId: 'reporter', source: 'schedule' });
      if (!('space' in first)) throw new Error(first.error);
      const canvasPath = path.join(workspace, first.space.folder!, 'canvas.md');
      fs.appendFileSync(canvasPath, '\n## My notes\n\nKeep my drafted reply.\n');
      const second = await invokeSkill({
        skillId: 'reporter', source: 'schedule', intent: 'Only the design channel', scheduledRun: { ...occurrence, output: 'legacy' },
      });
      if (!('space' in second)) throw new Error(second.error);
      expect(second.space.id).toBe(first.space.id);
      expect(second.canvasContent).toContain('Keep my drafted reply.');
      expect(frontmatterOf(second.canvasContent).canvas_artifacts).toBe(WHIM_REPORT_CANVAS_ID);
      const { instructions } = frontmatterOf(second.canvasContent);
      expect(instructions).toContain('Only the design channel');
      expect(instructions).toContain('read-only tools from: chat');
      expect(instructions).not.toContain('publish_scheduled_result');
    });

    it('fails explicitly if the skill instructions cannot be read', async () => {
      addSkill('missing', '');
      fs.unlinkSync(skills.get('missing').filePath);
      const result = await invokeSkill({ skillId: 'missing', scheduledRun: occurrence });
      expect(result).toEqual({ error: expect.stringContaining('SKILL.md is missing') });
      expect(spaces).toHaveLength(0);
    });
  });
