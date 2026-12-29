import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionRequest } from '@microsoft/copilot-sdk';
import type { ScheduledInvocation } from '../../shared/skill-schedule';

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, writeSync: vi.fn(actual.writeSync) };
});

const native = vi.hoisted(() => ({
  supported: vi.fn(() => true),
  show: vi.fn(),
  emit: vi.fn(),
  created: vi.fn(),
  listeners: new Map<string, (...args: unknown[]) => void>(),
}));
vi.mock('electron', () => ({
  ipcMain: { emit: native.emit },
  Notification: class {
    static isSupported = native.supported;
    constructor(options: unknown) { native.created(options); }
    on(event: string, callback: (...args: unknown[]) => void) { native.listeners.set(event, callback); }
    show = native.show;
  },
}));
vi.mock('../storage', async () => ({
  ...(await import('../workspace')),
  ...(await import('./skill-schedule-store')),
  ...(await import('../canvas/artifact-store')),
  documentMatches: (await import('../storage-documents')).documentMatches,
  readDocument: (await import('../storage-documents')).readDocument,
  writeDocument: (await import('../storage-documents')).writeDocument,
  getStorageGeneration: () => 0,
  withWorkspaceContext: (run: () => unknown) => run(),
  withStorageGeneration: (_generation: number, run: () => unknown) => run(),
  updateCanvasContent: (await import('../database')).updateCanvasContent,
  getSkill: async () => ({ name: 'Follow-ups' }),
  getSpace: async (id: string) => ({ id, folder: 'follow-ups', description: 'Follow-ups space' }),
}));
vi.mock('../database', () => ({ updateCanvasContent: vi.fn(() => ({ title: 'Follow-ups', titleChanged: false })) }));
vi.mock('../canvas-watcher', () => ({ markSelfWrite: vi.fn(), clearSelfWrite: vi.fn() }));
vi.mock('../notify', () => ({ notifyAllWindows: vi.fn() }));
vi.mock('../workspace', async importOriginal => ({
  ...(await importOriginal<typeof import('../workspace')>()), scheduleAutoCommit: vi.fn(),
}));
vi.mock('./skill-schedule-store', () => ({ completeScheduledRun: vi.fn(), failScheduledRun: vi.fn() }));

import { joinComments, splitCanvasDocument } from '../../shared/canvas-document';
import { notifyAllWindows } from '../notify';
import { updateCanvasContent } from '../storage';
import { scheduleAutoCommit } from '../workspace';
import { completeScheduledRun, failScheduledRun } from './skill-schedule-store';
import {
  createPublishScheduledResultTool,
  createScheduledResultContext,
  createUnattendedRun,
  finishReportRun,
  finishScheduledResult,
  markScheduledInteractionBlocked,
  reportFailedRun,
  scheduledPermissionDecision,
  type ScheduledResultContext,
} from './scheduled-result';
import { INTERRUPTED, setRunsInterrupted, stopRunBecause } from './scheduled-run-recovery';
import { isScheduledResultDocument, ScheduledResultEditor } from './scheduled-result-editor';
import * as storage from '../storage';

const initial = '---\nskills: [follow-ups]\nskill_invocation:\n  run_id: run-1\ninstructions: Read the skill snapshot\n---\n'
  + '# Follow-ups - Sep 6, 2026\n\nPreparing your result.\n';
const invocation: ScheduledInvocation = {
  scheduleId: 'schedule-1', runId: 'run-1', scheduledAt: '2026-09-07T02:00:00Z',
  timeZone: 'America/Los_Angeles', readOnlyServers: ['slack', 'github-mcp-server'],
};
const searched = [
  { source: 'slack', status: 'searched', detail: 'Threads from September 5-6.' },
  { source: 'github-mcp-server', status: 'searched', detail: 'Open review requests.' },
];
const useful = {
  body: '- [ ] Reply to Alex: confirm the launch date. [Thread](https://example.test/thread/123)',
  summary: 'One person is waiting on you.', outcome: 'ready', coverage: searched,
};

const thread = (body: string) => ({ id: body, quote: '', anchor: {}, comments: [{ body, updatedAt: '2026-09-07T03:00:00.000Z' }] });

let root: string;
let workspaceRoot: string;
let workingDir: string;
let canvas: string;
let context: ScheduledResultContext;

function publish(args: unknown = useful, target = context): unknown {
  const tool = createPublishScheduledResultTool(target);
  return tool.handler!(args, { sessionId: 'session', toolCallId: 'tool-1', toolName: tool.name, arguments: args });
}

function mcp(overrides: Partial<Extract<PermissionRequest, { kind: 'mcp' }>> = {}): PermissionRequest {
  return {
    kind: 'mcp', serverName: 'slack', toolName: 'search', toolTitle: 'Search',
    readOnly: true, ...overrides,
  };
}

function read(file: string, overrides: Partial<Extract<PermissionRequest, { kind: 'read' }>> = {}): PermissionRequest {
  return { kind: 'read', path: file, intention: 'Read source context', ...overrides };
}

beforeEach(async () => {
  vi.clearAllMocks();
  native.listeners.clear();
  native.supported.mockReturnValue(true);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whim-scheduled-result-')));
  workspaceRoot = path.join(root, 'workspace');
  workingDir = path.join(workspaceRoot, 'follow-ups');
  fs.mkdirSync(workingDir, { recursive: true });
  canvas = path.join(workingDir, 'canvas.md');
  fs.writeFileSync(canvas, initial);
  context = await createScheduledResultContext({ workspaceRoot, workingDir, spaceId: 'space-1', invocation });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('scheduled result publication', () => {
  it('persists a dated main canvas with original frontmatter, explicit coverage, and renderer/autocommit updates', async () => {
    const tool = createPublishScheduledResultTool(context);
    expect(tool).toMatchObject({ name: 'publish_scheduled_result', skipPermission: true, defer: 'never' });
    expect(await publish()).toMatchObject({ status: 'ready', spaceId: 'space-1' });
    const content = fs.readFileSync(canvas, 'utf-8');
    expect(content).toContain(initial.split('# Follow-ups')[0]);
    expect(content).toContain('# Follow-ups - Sep 6, 2026');
    expect(content).toContain(useful.body);
    expect(content).toContain('**slack**: searched');
    expect(content).toContain('**github-mcp-server**: searched');
    expect(content).not.toContain('Preparing your result.');
    expect(updateCanvasContent).toHaveBeenCalledWith('space-1', content);
    expect(notifyAllWindows).toHaveBeenCalledWith('canvas:content-updated', { spaceId: 'space-1', content });
    expect(scheduleAutoCommit).toHaveBeenCalledWith(workspaceRoot);
    expect(completeScheduledRun).not.toHaveBeenCalled();
  });

  describe('scheduled result follow-up edits', () => {
    let editor: ScheduledResultEditor;
    const edit = (body: string) => editor.tool.handler!(
      { body }, { sessionId: 'session', toolCallId: 'edit-1', toolName: editor.tool.name, arguments: { body } },
    );

    beforeEach(async () => {
      await publish();
      await finishScheduledResult(context);
      editor = new ScheduledResultEditor({ workspaceRoot, workingDir, spaceId: 'space-1' });
    });

    it('recognizes result-first spaces without treating legacy reports as editable results', () => {
      const metadata = 'skill_invocation:\n  instruction_snapshot: skill-instructions.md\n';
      expect(isScheduledResultDocument(`---\ncanvas_artifacts: false\n${metadata}---\n# Result`)).toBe(true);
      expect(isScheduledResultDocument(`---\ncanvas_artifacts: true\n${metadata}---\n# Report`)).toBe(false);
      expect(isScheduledResultDocument('# Ordinary canvas')).toBe(false);
    });

    it('requires a user turn, preserves metadata and coverage, and never changes the scheduled outcome', async () => {
      await expect(edit('Unexpected write')).rejects.toThrow(/active user follow-up/);
      const originalOutcome = { ...context.finished };
      await editor.beginTurn();
      const before = fs.readFileSync(canvas, 'utf-8');
      await edit(before.slice(before.indexOf('# Follow-ups')).replace('- [ ] Reply', '- [x] Reply'));
      await editor.endTurn();
      const content = fs.readFileSync(canvas, 'utf-8');
      expect(content).toContain('- [x] Reply');
      expect(content).toContain(initial.split('# Follow-ups')[0]);
      expect(content).toContain('## Source coverage');
      expect(content).toContain('**slack**: searched');
      expect(context.finished).toEqual(originalOutcome);
      expect(completeScheduledRun).toHaveBeenCalledTimes(1);
      expect(native.show).toHaveBeenCalledTimes(1);
      await expect(edit('Late edit')).rejects.toThrow(/active user follow-up/);
      await expect(publish()).rejects.toThrow(/already finished/);
    });

    it('captures a fresh baseline for each follow-up and merges edits made during the turn', async () => {
      for (const name of ['Alex', 'Sam']) {
        await editor.beginTurn();
        const before = fs.readFileSync(canvas, 'utf-8');
        fs.appendFileSync(canvas, `\nMy note for ${name}.\n`);
        await edit(before.slice(before.indexOf('# Follow-ups')).replace(`Reply to ${name}`, `Reply to ${name === 'Alex' ? 'Sam' : 'Jo'}`));
        await editor.endTurn();
      }
      const content = fs.readFileSync(canvas, 'utf-8');
      expect(content).toContain('Reply to Jo');
      expect(content).toContain('My note for Alex.');
      expect(content).toContain('My note for Sam.');
      expect(content).not.toContain('<<<<<<<');
    });

    it('keeps the comments on a result, whether or not the agent repeats them', async () => {
      fs.writeFileSync(canvas, joinComments(fs.readFileSync(canvas, 'utf-8'), [thread('Is this one done?')]));
      await editor.beginTurn();
      const { body } = splitCanvasDocument(fs.readFileSync(canvas, 'utf-8'));
      await edit(body.replace('- [ ]', '- [x]'));
      await edit(joinComments('Only this is left.', [thread('Forged')]));
      await editor.endTurn();
      const after = splitCanvasDocument(fs.readFileSync(canvas, 'utf-8'));
      expect(after.threads).toEqual([thread('Is this one done?')]);
      expect(after.body).toContain('Only this is left.');
    });

    it('rejects overlapping turns, drains accepted writes, and blocks late tools during completion', async () => {
      await editor.beginTurn();
      await expect(editor.beginTurn()).rejects.toThrow(/still finishing/);
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const realWrite = storage.writeDocument;
      const write = vi.spyOn(storage, 'writeDocument').mockImplementationOnce(async params => {
        await held;
        return realWrite(params);
      });
      const update = edit('One saved follow-up.');
      await vi.waitFor(() => expect(write).toHaveBeenCalled());
      const closing = editor.endTurn();
      await expect(edit('Late write')).rejects.toThrow(/active user follow-up/);
      await expect(editor.beginTurn()).rejects.toThrow(/still finishing/);
      release();
      await update;
      await closing;
      await editor.beginTurn();
      await edit('Second follow-up.');
      await editor.endTurn();
      expect(fs.readFileSync(canvas, 'utf-8')).toContain('Second follow-up.');
      expect(completeScheduledRun).toHaveBeenCalledTimes(1);
    });

    it('cancels queued edits before another follow-up can start', async () => {
      const before = fs.readFileSync(canvas, 'utf-8');
      await editor.beginTurn();
      const pending = edit('Should not be saved');
      const closing = editor.endTurn(true);
      await expect(pending).rejects.toThrow(/cancelled/);
      await closing;
      expect(fs.readFileSync(canvas, 'utf-8')).toBe(before);
      await editor.beginTurn();
      await edit('A deliberate retry');
      await editor.endTurn();
      expect(fs.readFileSync(canvas, 'utf-8')).toContain('A deliberate retry');
    });

    it('surfaces write failures without poisoning later edits or the original ledger', async () => {
      await editor.beginTurn();
      vi.spyOn(storage, 'writeDocument').mockRejectedValueOnce(new Error('Canvas changed during save'));
      await expect(edit('Rejected change')).rejects.toThrow('Canvas changed during save');
      await edit('Retry saved');
      await editor.endTurn();
      expect(fs.readFileSync(canvas, 'utf-8')).toContain('Retry saved');
      expect(completeScheduledRun).toHaveBeenCalledTimes(1);
      expect(native.show).toHaveBeenCalledTimes(1);
    });

    it('rejects metadata, empty bodies and symlink replacements', async () => {
      await editor.beginTurn();
      await expect(edit('---\nskills: []\n---\nReplacement')).rejects.toThrow(/without frontmatter/);
      await expect(edit(' ')).rejects.toThrow(/nonblank/);
      const outside = path.join(root, 'private.md');
      fs.writeFileSync(outside, 'Unrelated file');
      fs.unlinkSync(canvas);
      fs.symlinkSync(outside, canvas);
      await expect(edit('Overwrite')).rejects.toThrow(/link to another file/);
      await editor.endTurn(true);
      expect(fs.readFileSync(outside, 'utf-8')).toBe('Unrelated file');
    });
  });

  it('keeps comments left in the space before and during the run', async () => {
    fs.writeFileSync(canvas, joinComments(initial, [thread('Before')]));
    context = await createScheduledResultContext({ workspaceRoot, workingDir, spaceId: 'space-1', invocation });
    fs.writeFileSync(canvas, joinComments(initial, [thread('Before'), thread('During')]));
    await publish();
    await finishScheduledResult(context, 'Disconnected');
    const { body, threads } = splitCanvasDocument(fs.readFileSync(canvas, 'utf-8'));
    expect(threads).toEqual([thread('Before'), thread('During')]);
    expect(body).toContain(useful.body);
    expect(body).toContain('**Failed**: Disconnected.');
    expect(body).not.toContain('Preparing your result.');
  });

  it('removes the model title and coverage section, without duplicating host headings', async () => {
    await publish({ ...useful, body: '# Another title\n\nUseful follow-up.\n\n## Source coverage\n\nEverything was searched.\n\n## Next steps\n\nReply today.' });
    const content = fs.readFileSync(canvas, 'utf-8');
    expect(content.match(/^# /gm)).toHaveLength(1);
    expect(content.match(/^## Source coverage$/gm)).toHaveLength(1);
    expect(content).not.toContain('Everything was searched.');
    expect(content).toContain('## Next steps\n\nReply today.');
  });

  it('keeps a section of the skill\'s own that is called Coverage, and a body that opens with a rule', async () => {
    await publish({ ...useful, body: '---\n\nToday\'s numbers.\n\n---\n\n## Coverage\n\nTests cover 81% of lines.' });
    const content = fs.readFileSync(canvas, 'utf-8');
    expect(content).toContain('Today\'s numbers.');
    expect(content).toContain('## Coverage\n\nTests cover 81% of lines.');
  });

  it('preserves user edits to frontmatter, the title, checkboxes, and notes across multiple publications', async () => {
    fs.writeFileSync(canvas, initial.replace('instructions:', 'user_note: keep me\ninstructions:')
      .replace('Preparing your result.', 'My personal draft.'));
    await publish();
    let current = fs.readFileSync(canvas, 'utf-8');
    expect(current).toContain('My personal draft.');
    expect(current).toContain('user_note: keep me');
    fs.writeFileSync(canvas, current.replace('- [ ] Reply', '- [x] Reply')
      .replace('# Follow-ups - Sep 6, 2026', '# My renamed follow-ups - Sep 6, 2026') + '\nKeep this handwritten note.\n');
    await publish({ ...useful, body: useful.body + '\n\nAnother follow-up.' });
    current = fs.readFileSync(canvas, 'utf-8');
    expect(current).toContain('- [x] Reply');
    expect(current).toContain('Keep this handwritten note.');
    expect(current).toContain('# My renamed follow-ups - Sep 6, 2026');
    expect(current).toContain('My personal draft.');
    expect(current).toContain('user_note: keep me');
    expect(current).toContain('Another follow-up.');
  });

  it('downgrades missing coverage instead of claiming a complete or empty search', async () => {
    expect(await publish({ ...useful, coverage: searched.slice(0, 1) })).toMatchObject({ status: 'partial' });
    expect(fs.readFileSync(canvas, 'utf-8')).toContain('**github-mcp-server**: unavailable');
    expect((await finishScheduledResult(context)).status).toBe('partial');
  });

  it('uses the same host-generated downgrade summary in the tool, ledger and notification', async () => {
    const summary = 'Couldn\'t search github-mcp-server. The result says what was covered.';
    expect(await publish({
      ...useful, summary: 'Ready: every source was searched successfully.', coverage: searched.slice(0, 1),
    })).toMatchObject({ status: 'partial', summary });
    expect((await finishScheduledResult(context))).toEqual({ status: 'partial', summary });
    expect(completeScheduledRun).toHaveBeenCalledWith(workspaceRoot, 'schedule-1', 'run-1', {
      status: 'partial', summary, spaceId: 'space-1',
    });
    expect(native.created).toHaveBeenCalledWith(expect.objectContaining({ body: summary }));
  });

  it.each(['ready', 'empty', 'partial'])('reports needs-connection if %s claims omit all authorized sources', async outcome => {
    expect(await publish({ ...useful, outcome, coverage: [] })).toMatchObject({ status: 'needs-connection' });
    expect((await finishScheduledResult(context)).status).toBe('needs-connection');
  });

  it('accepts an explicitly empty selected source list without inventing source access', async () => {
    const local = await createScheduledResultContext({
      workspaceRoot, workingDir, spaceId: 'space-1', invocation: { ...invocation, readOnlyServers: [] },
    });
    await publish({ ...useful, outcome: 'empty', coverage: [] }, local);
    expect((await finishScheduledResult(local)).status).toBe('empty');
    expect(fs.readFileSync(canvas, 'utf-8')).toContain('No external sources were authorized');
  });

  it.each([
    null,
    { ...useful, body: ' \n ' },
    { ...useful, summary: '' },
    { ...useful, outcome: 'success' },
    { ...useful, coverage: null },
    { ...useful, path: '../other.md' },
    { ...useful, body: '---\nskills: [evil]\n---\nBody' },
    { ...useful, body: '# Title only' },
    { ...useful, coverage: [{ ...searched[0], source: 'Slack' }] },
    { ...useful, coverage: [{ ...searched[0], source: 'slack/other' }] },
    { ...useful, coverage: [searched[0], searched[0]] },
    { ...useful, coverage: [{ ...searched[0], status: 'successful' }] },
    { ...useful, coverage: [{ ...searched[0], detail: '  ' }] },
    { ...useful, coverage: [{ ...searched[0], filePath: 'elsewhere' }] },
  ])('rejects malformed or unauthorized publication input without persisting it (%#)', async args => {
    await expect(publish(args)).rejects.toThrow();
    expect(context.publication).toBeUndefined();
    expect(fs.readFileSync(canvas, 'utf-8')).toBe(initial);
    expect(scheduleAutoCommit).not.toHaveBeenCalled();
  });

  it('refuses a replaced canvas symlink, leaving its target unchanged', async () => {
    const unrelated = path.join(root, 'private.md');
    fs.writeFileSync(unrelated, 'private');
    fs.unlinkSync(canvas);
    fs.symlinkSync(unrelated, canvas);
    await expect(publish()).rejects.toThrow(/link to another file/);
    expect(context.publication).toBeUndefined();
    expect(fs.readFileSync(unrelated, 'utf-8')).toBe('private');
  });

  it('refuses a directory symlink swapped in after launch, including an in-workspace alias', async () => {
    const original = path.join(workspaceRoot, 'moved');
    fs.renameSync(workingDir, original);
    fs.symlinkSync(original, workingDir);
    await expect(publish()).rejects.toThrow(/link to another file/);
    expect(fs.readFileSync(path.join(original, 'canvas.md'), 'utf-8')).toBe(initial);
  });

  it('refuses a hard-linked canvas', async () => {
    fs.linkSync(canvas, path.join(root, 'other.md'));
    await expect(publish()).rejects.toThrow(/unlinked/);
    expect(fs.readFileSync(canvas, 'utf-8')).toBe(initial);
  });

  it('keeps the previous canvas intact and cleans staging files when a write fails', async () => {
    vi.mocked(fs.writeSync).mockImplementationOnce(() => { throw new Error('Disk full'); });
    await expect(publish()).rejects.toThrow('Disk full');
    expect(fs.readFileSync(canvas, 'utf-8')).toBe(initial);
    expect(fs.readdirSync(workingDir)).toEqual(['canvas.md']);
    expect(context.publication).toBeUndefined();
  });
});

describe('unattended permissions', () => {
  it('approves only exact selected MCP servers with explicit read-only metadata, never tool-name heuristics', () => {
    expect(scheduledPermissionDecision(context, mcp())).toEqual({ kind: 'approve-once' });
    expect(scheduledPermissionDecision(context, mcp({ readOnly: false, toolName: 'read_everything' }))).toMatchObject({ kind: 'reject' });
    expect(scheduledPermissionDecision(context, mcp({ readOnly: undefined }))).toMatchObject({ kind: 'reject' });
    for (const serverName of ['Slack', 'slack-extra', 'other', '*']) {
      expect(scheduledPermissionDecision(context, mcp({ serverName }))).toMatchObject({ kind: 'reject' });
    }
    expect([...context.blockedReasons]).toContain('Slack isn\'t one of this schedule\'s sources. Edit the schedule to add it.');
  });

  it('snapshots source identities instead of following configuration mutations', async () => {
    const selected = ['slack'];
    const target = await createScheduledResultContext({
      workspaceRoot, workingDir, spaceId: 'space-1', invocation: { ...invocation, readOnlyServers: selected },
    });
    selected.push('other');
    expect(scheduledPermissionDecision(target, mcp({ serverName: 'other' }))).toMatchObject({ kind: 'reject' });
  });

  it('allows concrete workspace reads, including skill snapshots, directories and previous spaces', () => {
    fs.writeFileSync(path.join(workingDir, 'skill-instructions.md'), 'Skill snapshot');
    fs.mkdirSync(path.join(workspaceRoot, 'previous'));
    fs.writeFileSync(path.join(workspaceRoot, 'previous', 'canvas.md'), 'Previous findings');
    for (const target of ['canvas.md', 'skill-instructions.md', '.', '../previous/canvas.md', workspaceRoot]) {
      expect(scheduledPermissionDecision(context, read(target))).toEqual({ kind: 'approve-once' });
    }
  });

  it('denies missing, escaping, prefix-collision and symbolic-link read paths', () => {
    const outside = path.join(root, 'workspace-other');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.md'), 'secret');
    fs.writeFileSync(path.join(root, 'canvas.md'), 'private canvas');
    fs.symlinkSync(outside, path.join(workingDir, 'escape'));
    fs.symlinkSync(canvas, path.join(workingDir, 'alias.md'));
    for (const target of ['', 'missing.md', '../../workspace-other/secret.md', outside, 'escape/secret.md', 'escape/../canvas.md', 'alias.md']) {
      expect(scheduledPermissionDecision(context, read(target))).toMatchObject({ kind: 'reject' });
    }
  });

  it('approves files spelled the way the workspace was opened, when that is a link', async () => {
    const opened = path.join(root, 'opened');
    fs.symlinkSync(workspaceRoot, opened, 'dir');
    const linked = await createScheduledResultContext({
      workspaceRoot: opened, workingDir: path.join(opened, 'follow-ups'), spaceId: 'space-1', invocation,
    });
    for (const target of [path.join(opened, 'follow-ups', 'canvas.md'), canvas]) {
      expect(scheduledPermissionDecision(linked, read(target))).toEqual({ kind: 'approve-once' });
    }
    expect(linked.blockedReasons.size).toBe(0);
  });

  it('lets an old report run write only inside its own space', () => {
    const run = createUnattendedRun({ workspaceRoot, workingDir, spaceId: 'space-1', invocation: { ...invocation, output: 'legacy' } });
    const write = (fileName: string, moved?: string): PermissionRequest => ({
      kind: 'write', fileName, intention: 'Write', diff: '', canOfferSessionApproval: false,
      ...(moved ? { fileEdits: [{ after: { path: moved, content: '' } }] } : {}),
    });
    fs.symlinkSync(root, path.join(workingDir, 'escape'));
    for (const file of ['report.html', path.join(workingDir, 'data', 'report.json')]) {
      expect(scheduledPermissionDecision(run, write(file))).toEqual({ kind: 'approve-once' });
    }
    for (const request of [
      write(path.join(workspaceRoot, 'other', 'canvas.md')), write('../other.md'), write('escape/secret.md'),
      write(workingDir), write('report.html', path.join(root, 'elsewhere.html')),
    ]) expect(scheduledPermissionDecision(run, request)).toMatchObject({ kind: 'reject' });
    expect(scheduledPermissionDecision(run, mcp())).toEqual({ kind: 'approve-once' });
    expect(scheduledPermissionDecision(run, mcp({ serverName: 'mail' }))).toMatchObject({ kind: 'reject' });
  });

  it('denies managed approvals and sandbox bypass without prompting', () => {
    expect(scheduledPermissionDecision(context, read(canvas, { managedApprovalRequired: true }))).toMatchObject({ kind: 'reject' });
    expect(scheduledPermissionDecision(context, mcp({ managedApprovalRequired: true }))).toMatchObject({ kind: 'reject' });
    expect(scheduledPermissionDecision(context, read(canvas, { requestSandboxBypass: true }))).toMatchObject({ kind: 'reject' });
    expect([...context.blockedReasons].join('\n')).toContain('Your organization requires a person');
    expect([...context.blockedReasons].join('\n')).toContain('leave its sandbox');
  });

  it('rejects raw canvas writes, unrelated writes, shell, URL, and custom tools', () => {
    const requests: PermissionRequest[] = [
      { kind: 'write', fileName: canvas, intention: 'Publish', diff: 'result', newFileContents: 'result', canOfferSessionApproval: false },
      { kind: 'write', fileName: path.join(root, 'unrelated.md'), intention: 'Write', diff: 'change', canOfferSessionApproval: false },
      {
        kind: 'shell', fullCommandText: 'cat canvas.md', intention: 'Read', canOfferSessionApproval: false,
        commands: [], hasWriteFileRedirection: false, possiblePaths: [], possibleUrls: [],
      },
      { kind: 'url', url: 'https://example.test', intention: 'Read' },
      { kind: 'custom-tool', toolName: 'publish_scheduled_result', toolDescription: 'Publish', args: {} },
    ];
    for (const request of requests) expect(scheduledPermissionDecision(context, request)).toMatchObject({ kind: 'reject' });
    expect(native.show).not.toHaveBeenCalled();
  });
});

describe('scheduled completion', () => {
  it('seals the publisher while draining accepted writes before completing the ledger', async () => {
    const publication = publish();
    const completion = finishScheduledResult(context);
    const repeated = finishScheduledResult(context);
    expect(completeScheduledRun).not.toHaveBeenCalled();
    expect(scheduledPermissionDecision(context, mcp())).toMatchObject({ kind: 'reject' });
    await expect(publish()).rejects.toThrow(/already finished/);
    await publication;
    expect(await completion).toEqual({ status: 'ready', summary: useful.summary });
    expect(await repeated).toBe(context.finished);
    expect(fs.readFileSync(canvas, 'utf-8')).toContain(useful.body);
    expect(completeScheduledRun).toHaveBeenCalledTimes(1);
    expect(native.show).toHaveBeenCalledTimes(1);
  });

  it('completes once and notification clicks open the ordinary space, never an artifact', async () => {
    await publish();
    const result = (await finishScheduledResult(context));
    expect(result).toEqual({ status: 'ready', summary: useful.summary });
    expect((await finishScheduledResult(context, 'late error'))).toBe(result);
    expect(completeScheduledRun).toHaveBeenCalledExactlyOnceWith(workspaceRoot, 'schedule-1', 'run-1', {
      status: 'ready', summary: useful.summary, spaceId: 'space-1',
    });
    expect(native.show).toHaveBeenCalledTimes(1);
    native.listeners.get('click')!();
    expect(native.emit).toHaveBeenCalledWith('canvas-window:open', undefined, { kind: 'space', id: 'space-1', title: '' });
    await expect(publish()).rejects.toThrow(/already finished/);
    expect(scheduledPermissionDecision(context, read(canvas))).toMatchObject({ kind: 'reject' });
  });

  it('records a published empty result durably without a native notification', async () => {
    await publish({ ...useful, outcome: 'empty', body: 'No unanswered requests in the searched window.', summary: 'Nothing needs follow-up.' });
    expect((await finishScheduledResult(context))).toEqual({ status: 'empty', summary: 'Nothing needs follow-up.' });
    expect(completeScheduledRun).toHaveBeenCalledWith(workspaceRoot, 'schedule-1', 'run-1', {
      status: 'empty', summary: 'Nothing needs follow-up.', spaceId: 'space-1',
    });
    expect(native.show).not.toHaveBeenCalled();
  });

  it('makes no-output failure visible without destroying user content', async () => {
    fs.appendFileSync(canvas, '\nA draft the user wrote while waiting.\n');
    expect((await finishScheduledResult(context)).status).toBe('failed');
    const content = fs.readFileSync(canvas, 'utf-8');
    expect(content).toContain('A draft the user wrote while waiting.');
    expect(content).toContain('without saving a result');
    expect(content).toContain('**Failed**');
    expect(notifyAllWindows).toHaveBeenCalledWith('canvas:content-updated', { spaceId: 'space-1', content });
    expect(native.show).toHaveBeenCalledTimes(1);
  });

  it('records blocked no-output runs as needs-connection with visible reasons', async () => {
    markScheduledInteractionBlocked(context, 'Slack requires sign-in.');
    markScheduledInteractionBlocked(context, 'Slack requires sign-in.');
    expect((await finishScheduledResult(context)).status).toBe('needs-connection');
    expect(fs.readFileSync(canvas, 'utf-8')).toContain('Slack requires sign-in.');
    expect(native.created).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Follow-ups - Sep 6, 2026: Needs connection', body: 'Nothing was saved. Slack requires sign-in.',
    }));
  });

  it('downgrades useful results when necessary reads or interactions were blocked after publishing', async () => {
    await publish();
    markScheduledInteractionBlocked(context, 'Could not read previous source context.');
    expect((await finishScheduledResult(context)).status).toBe('partial');
    const content = fs.readFileSync(canvas, 'utf-8');
    expect(content).toContain(useful.body);
    expect(content).toContain('**Partial result**');
    expect(content).toContain('Outcome: Partial result');
    expect(content).not.toContain('Outcome: Ready');
    expect(content).toContain('Could not read previous source context.');
  });

  it('execution errors always fail but preserve the useful result and user edits', async () => {
    await publish();
    fs.appendFileSync(canvas, '\nMy saved response draft.\n');
    expect((await finishScheduledResult(context, 'SDK disconnected'))).toMatchObject({ status: 'failed' });
    const content = fs.readFileSync(canvas, 'utf-8');
    expect(content).toContain(useful.body);
    expect(content).toContain('My saved response draft.');
    expect(content).toContain('SDK disconnected');
    expect(content).toContain('Outcome: Failed');
    expect(content).not.toContain('Outcome: Ready');
    expect(completeScheduledRun).toHaveBeenCalledWith(workspaceRoot, 'schedule-1', 'run-1',
      expect.objectContaining({ status: 'failed', summary: expect.stringContaining('SDK disconnected') }));
  });

  it('leaves a run that never started to whoever launched it', async () => {
    expect(await finishScheduledResult(context, 'No network', false)).toMatchObject({ status: 'failed' });
    expect(fs.readFileSync(canvas, 'utf-8')).toBe(initial);
    expect(completeScheduledRun).not.toHaveBeenCalled();
    expect(failScheduledRun).not.toHaveBeenCalled();
    expect(native.show).not.toHaveBeenCalled();
  });

  describe('when whim closes', () => {
    beforeEach(() => { setRunsInterrupted(true); });
    afterEach(() => { setRunsInterrupted(false); });

    it('leaves an unfinished run to be tried again, without a word', async () => {
      vi.mocked(failScheduledRun).mockReturnValueOnce('retry');
      await finishScheduledResult(context, 'Stopped by user');
      expect(failScheduledRun).toHaveBeenCalledExactlyOnceWith(workspaceRoot, 'schedule-1', 'run-1', INTERRUPTED.summary, 2);
      expect(fs.readFileSync(canvas, 'utf-8')).toBe(initial);
      expect(native.show).not.toHaveBeenCalled();
    });

    it('counts a report an old schedule already filed, and tries the run again otherwise', async () => {
      const finish = (published: boolean) => finishReportRun(
        createUnattendedRun({ workspaceRoot, workingDir, spaceId: 'space-1', invocation: { ...invocation, output: 'legacy' } }),
        { error: 'Stopped by user', published, started: true, repeatable: true },
      );
      await finish(true);
      expect(completeScheduledRun).toHaveBeenCalledExactlyOnceWith(workspaceRoot, 'schedule-1', 'run-1', expect.objectContaining({ status: 'ready' }));
      expect(failScheduledRun).not.toHaveBeenCalled();
      await finish(false);
      expect(failScheduledRun).toHaveBeenCalledExactlyOnceWith(workspaceRoot, 'schedule-1', 'run-1', INTERRUPTED.summary, 2);
      expect(native.show).not.toHaveBeenCalled();
    });

    it('counts a result that was already saved', async () => {
      await publish();
      expect(await finishScheduledResult(context, 'Stopped by user')).toEqual({ status: 'ready', summary: useful.summary });
      expect(failScheduledRun).not.toHaveBeenCalled();
      expect(completeScheduledRun).toHaveBeenCalledTimes(1);
    });
  });

  it('says why whim stopped a run instead of blaming the user', async () => {
    vi.mocked(failScheduledRun).mockReturnValueOnce('failed');
    await stopRunBecause('run-1', { summary: 'Stopped after two hours.', attempts: 1 }, async () => {
      await finishScheduledResult(context, 'Stopped by user');
    });
    expect(context.finished?.summary).toBe('Stopped after two hours.');
    expect(fs.readFileSync(canvas, 'utf-8')).toContain('Stopped after two hours.');
    expect(native.show).toHaveBeenCalledTimes(1);
  });

  it('explains a run that failed before its agent took over, above the comments', async () => {
    fs.writeFileSync(canvas, joinComments(initial, [thread('A note')]));
    await reportFailedRun({ workspaceRoot, skillId: 'follow-ups', output: 'canvas', spaceId: 'space-1' }, 'No network. Choose Run now to try again.');
    expect(fs.readFileSync(canvas, 'utf-8')).toMatch(/Preparing your result\.\n\n## Scheduled run status\n\n\*\*Failed\*\*: No network[^\n]*\n\n:::whim-comments/);
    expect(native.created).toHaveBeenCalledWith(expect.objectContaining({ title: 'Follow-ups: Failed' }));
  });

  it.each([
    [{ published: true }, [], 'ready', 0],
    [{ published: true }, ['Mail isn\'t one of this schedule\'s sources.'], 'partial', 0],
    [{ published: false }, ['Mail isn\'t one of this schedule\'s sources.'], 'needs-connection', 1],
    [{ published: false }, [], 'failed', 1],
    [{}, [], 'ready', 0],
  ] as const)('settles an old report run from what it filed and what it was refused (%#)', async (outcome, reasons, status, notifications) => {
    const run = createUnattendedRun({ workspaceRoot, workingDir, spaceId: 'space-1', invocation: { ...invocation, output: 'legacy' } });
    reasons.forEach(reason => markScheduledInteractionBlocked(run, reason));
    await finishReportRun(run, { ...outcome, started: true, repeatable: true });
    expect(completeScheduledRun).toHaveBeenCalledExactlyOnceWith(workspaceRoot, 'schedule-1', 'run-1', expect.objectContaining({ status }));
    expect(native.show).toHaveBeenCalledTimes(notifications);
    expect(fs.readFileSync(canvas, 'utf-8')).toBe(initial);
  });

  it.each([{ manual: true }, { scheduleId: '' }])('manual/unsaved previews publish normally but do not touch the ledger (%#)', async override => {
    const manual = await createScheduledResultContext({
      workspaceRoot, workingDir, spaceId: 'space-1', invocation: { ...invocation, ...override },
    });
    await publish(useful, manual);
    expect((await finishScheduledResult(manual)).status).toBe('ready');
    expect(completeScheduledRun).not.toHaveBeenCalled();
    expect(fs.readFileSync(canvas, 'utf-8')).toContain(useful.body);
  });

  it('rejects a retained manual-run tool after finish without writes, notifications or ledger activity', async () => {
    const manual = await createScheduledResultContext({
      workspaceRoot, workingDir, spaceId: 'space-1', invocation: { ...invocation, manual: true },
    });
    const tool = createPublishScheduledResultTool(manual);
    const call = { sessionId: 'session', toolCallId: 'tool-1', toolName: tool.name, arguments: useful };
    await tool.handler!(useful, call);
    (await finishScheduledResult(manual));
    const completed = fs.readFileSync(canvas, 'utf-8');
    const writes = vi.mocked(scheduleAutoCommit).mock.calls.length;
    await expect(tool.handler!({ ...useful, body: 'A later user conversation.' }, call)).rejects.toThrow(/already finished/);
    expect(fs.readFileSync(canvas, 'utf-8')).toBe(completed);
    expect(scheduleAutoCommit).toHaveBeenCalledTimes(writes);
    expect(native.show).toHaveBeenCalledTimes(1);
    expect(completeScheduledRun).not.toHaveBeenCalled();
  });

  it('surfaces ledger failures on canvas and notifies once instead of reporting success', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(completeScheduledRun).mockImplementationOnce(() => { throw new Error('Ledger unavailable'); });
    await publish();
    const result = (await finishScheduledResult(context));
    expect(result.status).toBe('failed');
    expect(result.summary).toContain('couldn\'t record this run');
    expect(fs.readFileSync(canvas, 'utf-8')).toContain('couldn\'t record this run');
    expect((await finishScheduledResult(context))).toBe(result);
    expect(completeScheduledRun).toHaveBeenCalledTimes(1);
    expect(native.show).toHaveBeenCalledTimes(1);
  });

  it('never writes through a replaced symlink while surfacing failure to the ledger, renderer and OS', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const unrelated = path.join(root, 'private.md');
    fs.writeFileSync(unrelated, 'private');
    fs.unlinkSync(canvas);
    fs.symlinkSync(unrelated, canvas);
    expect((await finishScheduledResult(context)).status).toBe('failed');
    expect(fs.readFileSync(unrelated, 'utf-8')).toBe('private');
    expect(notifyAllWindows).toHaveBeenCalledWith('space:processed', { spaceId: 'space-1' });
    expect(completeScheduledRun).toHaveBeenCalledWith(workspaceRoot, 'schedule-1', 'run-1',
      expect.objectContaining({ status: 'failed', summary: expect.stringContaining('couldn\'t save') }));
    expect(native.show).toHaveBeenCalledTimes(1);
  });
});
