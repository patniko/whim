import * as fs from 'fs';
import * as path from 'path';
import { ipcMain } from 'electron';
import type { PermissionRequest, Tool } from '@microsoft/copilot-sdk';
import type { ScheduledInvocation, ScheduledRunStatus, SkillSchedule } from '../../shared/skill-schedule';
import { scheduledRunLabels } from '../../shared/skill-schedule';
import { joinCanvasDocument, mergeCanvasDocuments, splitCanvasDocument, splitComments } from '../../shared/canvas-document';
import { splitFrontmatter } from '../../shared/frontmatter';
import { extractMarkdownTitleInfo } from '../../shared/markdown-title';
import { merge3Async } from '../../shared/text-merge-node';
import { showNotification } from '../notifications';
import { completeScheduledRun, failScheduledRun, getSkill, getSpace, readDocument, writeDocument } from '../storage';
import { announceDocument } from '../canvas-watcher';
import { notifyAllWindows } from '../notify';
import { resolveSpaceFolder, scheduleAutoCommit } from '../workspace';
import { editDocument } from './canvas-editor-state';
import { INTERRUPTED, reasonRunStopped, sentence, tryAgain } from './scheduled-run-recovery';

type FinishedResult = { status: Exclude<ScheduledRunStatus, 'running'>; summary: string };
type PublicationOutcome = 'ready' | 'empty' | 'partial' | 'needs-connection';
interface SourceCoverage {
  source: string;
  status: 'searched' | 'unavailable';
  detail: string;
}
interface Publication {
  body: string;
  summary: string;
  outcome: PublicationOutcome;
  coverage: SourceCoverage[];
}
export interface ScheduledCanvasTarget {
  workspaceRoot: string;
  workingDir: string;
  spaceId: string;
}
/** A target whose folders are real ones, and the workspace path as the user opened it. */
export interface ResolvedCanvasTarget extends ScheduledCanvasTarget {
  openedRoot: string;
}
interface ContextParams extends ScheduledCanvasTarget {
  invocation: ScheduledInvocation;
}
/** A run with nobody at the keyboard: what it may touch, and what it was refused. */
export interface UnattendedRun extends ResolvedCanvasTarget {
  invocation: ScheduledInvocation;
  readonly blockedReasons: Set<string>;
  finished?: FinishedResult;
  finishing?: Promise<FinishedResult>;
}
export interface ScheduledResultContext extends UnattendedRun {
  readonly initialBaseline: string;
  publication?: Publication;
  /** Agent-authored revision, deliberately excluding concurrent user edits. */
  generatedBaseline: string;
  pendingPublications?: Promise<void>;
}

const MAX_CANVAS_BYTES = 8 * 1024 * 1024;
const MAX_BODY_LENGTH = 1024 * 1024;

// ── Paths ────────────────────────────────────────────────

const IS_WINDOWS = path.sep === '\\';

function samePath(left: string, right: string): boolean {
  return IS_WINDOWS ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** The rest of a path below a folder, or null when it is somewhere else. Leaves `..` for the caller to follow. */
function below(folder: string, target: string): string | null {
  if (samePath(target, folder)) return '';
  const prefix = folder.endsWith(path.sep) ? folder : folder + path.sep;
  return samePath(target.slice(0, prefix.length), prefix) ? target.slice(prefix.length) : null;
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Follow a path from the workspace root, trusting no links on the way. The root
 * itself can be a link, so a path spelled the way the user opened it counts too.
 */
function followPath(target: ResolvedCanvasTarget, file: string): string {
  const spelled = IS_WINDOWS ? file.replace(/\//g, '\\') : file;
  const rest = below(target.workspaceRoot, spelled) ?? below(target.openedRoot, spelled);
  if (rest === null) throw new Error('It is outside this workspace.');
  let current = target.workspaceRoot;
  // Inspect before collapsing "..": link/../file can address a different file
  // than path.resolve() when the operating system follows the link first.
  for (const part of rest.split(path.sep).filter(Boolean)) {
    current = path.resolve(current, part);
    if (!isWithin(target.workspaceRoot, current)) throw new Error('It is outside this workspace.');
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('It is a link to another file.');
  }
  return current;
}

function checkedPath(target: ResolvedCanvasTarget, file: string): string {
  const followed = followPath(target, file);
  if (!fs.existsSync(followed)) throw new Error('It doesn\'t exist.');
  const canonical = fs.realpathSync(followed);
  if (!samePath(canonical, followed)) throw new Error('It is a link to another file.');
  const stat = fs.statSync(canonical);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('It isn\'t an ordinary file or folder.');
  return canonical;
}

function canvasPath(target: ResolvedCanvasTarget): string {
  try {
    checkedPath(target, target.workingDir);
    return checkedPath(target, path.join(target.workingDir, 'canvas.md'));
  } catch (error) {
    throw new Error(`This space's canvas can't be used. ${errorMessage(error)}`);
  }
}

export async function readScheduledCanvas(target: ResolvedCanvasTarget): Promise<string> {
  return readDocument(canvasPath(target), target.workspaceRoot, true);
}

export function resolveScheduledCanvasTarget(params: ScheduledCanvasTarget): ResolvedCanvasTarget {
  const openedRoot = path.resolve(params.workspaceRoot);
  const target = { workspaceRoot: fs.realpathSync(openedRoot), openedRoot, workingDir: '', spaceId: params.spaceId };
  target.workingDir = checkedPath(target, path.resolve(params.workingDir));
  if (target.workingDir === target.workspaceRoot || !fs.statSync(target.workingDir).isDirectory()) {
    throw new Error('Scheduled results require an owned space directory.');
  }
  if (!params.spaceId.trim()) throw new Error('A scheduled result requires a space ID.');
  return target;
}

// ── What an unattended run may do ────────────────────────

export function createUnattendedRun(params: ContextParams): UnattendedRun {
  return {
    ...resolveScheduledCanvasTarget(params),
    // Snapshot authorization so a later configuration edit cannot widen this run.
    invocation: { ...params.invocation, readOnlyServers: [...params.invocation.readOnlyServers] },
    blockedReasons: new Set(),
  };
}

export async function createScheduledResultContext(params: ContextParams): Promise<ScheduledResultContext> {
  const run = createUnattendedRun(params);
  const initialBaseline = await readScheduledCanvas(run);
  return { ...run, initialBaseline, generatedBaseline: initialBaseline };
}

export function markScheduledInteractionBlocked(run: UnattendedRun, reason: string): void {
  if (!run.finished && !run.finishing) run.blockedReasons.add(reason.trim() || 'Something this run asked for was blocked.');
}

/** Every file a write touches has to be inside the run's own space. */
function writesOnlyItsSpace(run: UnattendedRun, request: Extract<PermissionRequest, { kind: 'write' }>): boolean {
  const edited = (request.fileEdits ?? []).flatMap(({ before, after }) => [before?.path, after?.path]);
  return [request.fileName, ...edited].every(file => {
    if (file === undefined) return true;
    try {
      const target = followPath(run, path.isAbsolute(file) ? file : `${run.workingDir}${path.sep}${file}`);
      return target !== run.workingDir && isWithin(run.workingDir, target);
    } catch {
      return false;
    }
  });
}

const BLOCKED_KINDS: Partial<Record<PermissionRequest['kind'], string>> = {
  shell: 'A scheduled run can\'t run commands.',
  url: 'A scheduled run can\'t open web pages by itself.',
};

/**
 * Answer a permission request nobody is there to answer. It may read this
 * workspace and use read-only tools from the sources the user picked. A run
 * from before results went straight to the canvas also writes its report's
 * files into its own space.
 */
export function scheduledPermissionDecision(
  run: UnattendedRun, request: PermissionRequest,
): { kind: 'approve-once' } | { kind: 'reject'; feedback?: string } {
  if (run.finished || run.finishing) return { kind: 'reject' };
  let reason: string;
  if (request.managedApprovalRequired) {
    reason = 'Your organization requires a person to approve this, and nobody is there during a scheduled run.';
  } else if ('requestSandboxBypass' in request && request.requestSandboxBypass) {
    reason = 'A scheduled run can\'t leave its sandbox.';
  } else if (request.kind === 'mcp') {
    const selected = run.invocation.readOnlyServers.includes(request.serverName);
    if (selected && request.readOnly === true) return { kind: 'approve-once' };
    reason = selected
      ? `A scheduled run can only read, and ${request.toolName} from ${request.serverName} may change things.`
      : `${request.serverName} isn't one of this schedule's sources. Edit the schedule to add it.`;
  } else if (request.kind === 'read') {
    try {
      if (typeof request.path !== 'string' || !request.path.trim()) throw new Error('No file was named.');
      checkedPath(run, path.isAbsolute(request.path) ? request.path : `${run.workingDir}${path.sep}${request.path}`);
      return { kind: 'approve-once' };
    } catch (error) {
      reason = `Couldn't read ${request.path}. ${errorMessage(error)}`;
    }
  } else if (request.kind === 'write') {
    if (run.invocation.output === 'legacy' && writesOnlyItsSpace(run, request)) return { kind: 'approve-once' };
    reason = `A scheduled run can't change ${request.fileName}.`;
  } else {
    reason = BLOCKED_KINDS[request.kind] ?? 'A scheduled run can\'t use tools that need your approval.';
  }
  markScheduledInteractionBlocked(run, reason);
  return { kind: 'reject', feedback: reason };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ── Publishing ───────────────────────────────────────────

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`${label} must be nonblank text of at most ${max} characters.`);
  }
  return value.trim();
}

function validatePublication(context: ScheduledResultContext, args: unknown): Publication {
  if (!record(args) || Object.keys(args).some(key => !['body', 'summary', 'outcome', 'coverage'].includes(key))) {
    throw new Error('Expected only body, summary, outcome, and coverage.');
  }
  const body = text(args.body, 'body', MAX_BODY_LENGTH);
  const summary = text(args.summary, 'summary', 1000);
  const outcome = args.outcome;
  if (outcome !== 'ready' && outcome !== 'empty' && outcome !== 'partial' && outcome !== 'needs-connection') {
    throw new Error('Invalid scheduled result outcome.');
  }
  if (!Array.isArray(args.coverage)) throw new Error('coverage must be an array.');
  const supplied = new Map<string, SourceCoverage>();
  for (const item of args.coverage) {
    if (!record(item) || Object.keys(item).some(key => !['source', 'status', 'detail'].includes(key))
      || typeof item.source !== 'string' || !context.invocation.readOnlyServers.includes(item.source)
      || supplied.has(item.source) || (item.status !== 'searched' && item.status !== 'unavailable')) {
      throw new Error('Coverage must use each exact authorized source identity at most once and a valid status.');
    }
    supplied.set(item.source, {
      source: item.source,
      status: item.status,
      detail: text(item.detail, 'coverage detail', 4000),
    });
  }
  const coverage = [...new Set(context.invocation.readOnlyServers)].map(source => supplied.get(source) ?? {
    source, status: 'unavailable' as const, detail: 'No coverage was reported for this authorized source.',
  });
  return { body, summary, outcome, coverage };
}

function publicationStatus(context: ScheduledResultContext, publication: Publication): PublicationOutcome {
  const unavailable = publication.coverage.some(item => item.status === 'unavailable');
  if (publication.outcome === 'needs-connection') return 'needs-connection';
  if (unavailable || context.blockedReasons.size) {
    if (publication.coverage.length && !publication.coverage.some(item => item.status === 'searched')) {
      return 'needs-connection';
    }
    return 'partial';
  }
  return publication.outcome;
}

function publicationSummary(context: ScheduledResultContext, publication: Publication): string {
  const unavailable = publication.coverage.filter(item => item.status === 'unavailable').map(item => item.source);
  if (unavailable.length) return `Couldn't search ${unavailable.join(', ')}. The result says what was covered.`;
  if (context.blockedReasons.size) return 'Some access was blocked. The result says what was covered.';
  return publication.summary;
}

/** The host owns the title and coverage; model headings must not duplicate them. */
function resultBody(body: string): string {
  if (splitFrontmatter(body)) throw new Error('Publish Markdown body only, without frontmatter.');
  const lines = splitComments(body).body.split(/\r?\n/);
  if (/^#\s+/.test(lines[0])) lines.shift();
  const kept: string[] = [];
  let coverageLevel = 0;
  let fence: string | undefined;
  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) {
      fence = fence ? undefined : marker;
    }
    const heading = !fence ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (heading && /^source\s+coverage$/i.test(heading[2])) {
      coverageLevel = heading[1].length;
      continue;
    }
    if (heading && coverageLevel && heading[1].length <= coverageLevel) coverageLevel = 0;
    if (coverageLevel) continue;
    kept.push(heading?.[1] === '#' ? `#${line}` : line);
  }
  return text(kept.join('\n'), 'Markdown result body', MAX_BODY_LENGTH);
}

function inline(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>#]/g, '\\$&');
}

function renderPublication(
  context: ScheduledResultContext,
  publication: Publication,
  status: FinishedResult['status'] = publicationStatus(context, publication),
): string {
  const initial = splitCanvasDocument(context.initialBaseline);
  const date = new Date(context.invocation.scheduledAt).toLocaleDateString('en-US', {
    timeZone: context.invocation.timeZone, year: 'numeric', month: 'short', day: 'numeric',
  });
  const heading = /^#\s+(.+)$/m.exec(initial.body)?.[1] ?? `Scheduled result - ${date}`;
  const coverage = publication.coverage.length
    ? publication.coverage.map(item => `- **${inline(item.source)}**: ${item.status} - ${inline(item.detail)}`).join('\n')
    : 'No external sources were authorized for this run.';
  return joinCanvasDocument({
    ...initial,
    body: `# ${heading}\n\n${resultBody(publication.body)}\n\n## Source coverage\n\n`
      + `Outcome: ${scheduledRunLabels[status]}\n\n${coverage}\n`,
  });
}

/** Combine what the agent wrote with what the user changed in the meantime. */
export function mergeIntoCanvas(base: string, current: string, generated: string): Promise<string> {
  return mergeCanvasDocuments(base, current, generated, async (...texts) => (await merge3Async(...texts)).merged);
}

/** Save the canvas of a scheduled result, applying the edit again if someone else saved in between. */
export async function persistScheduledCanvas(target: ResolvedCanvasTarget, transform: (current: string) => Promise<string>): Promise<void> {
  const { spaceId, workspaceRoot } = target;
  for (let attempt = 1; ; attempt++) {
    const current = await readScheduledCanvas(target);
    const content = await transform(current);
    if (content === current) return;
    if (Buffer.byteLength(content, 'utf-8') > MAX_CANVAS_BYTES) throw new Error('Result exceeds the safe canvas size.');
    try {
      const updated = await writeDocument({
        filePath: canvasPath(target), root: workspaceRoot, content, expected: current, spaceId, strict: true,
      });
      if (updated.titleChanged) notifyAllWindows('space:title-updated', { spaceId, title: updated.title });
      announceDocument({ documentId: spaceId, workspace: workspaceRoot, filePath: canvasPath(target), folder: target.workingDir, spaceId }, content);
      scheduleAutoCommit(workspaceRoot);
      return;
    } catch (error) {
      if (attempt >= 5 || !errorMessage(error).includes('merge_stale')) throw error;
    }
  }
}

export function createPublishScheduledResultTool(context: ScheduledResultContext): Tool {
  return {
    name: 'publish_scheduled_result',
    description: 'Persist the scheduled Markdown result to this space canvas. Report coverage for every authorized source; unavailable or omitted sources prevent a complete outcome. Do not include a title or coverage section in body.',
    skipPermission: true,
    defer: 'never',
    parameters: {
      type: 'object', additionalProperties: false,
      required: ['body', 'summary', 'outcome', 'coverage'],
      properties: {
        body: { type: 'string', minLength: 1, maxLength: MAX_BODY_LENGTH },
        summary: { type: 'string', minLength: 1, maxLength: 1000 },
        outcome: { type: 'string', enum: ['ready', 'empty', 'partial', 'needs-connection'] },
        coverage: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false, required: ['source', 'status', 'detail'],
            properties: {
              source: { type: 'string', enum: context.invocation.readOnlyServers },
              status: { type: 'string', enum: ['searched', 'unavailable'] },
              detail: { type: 'string', minLength: 1, maxLength: 4000 },
            },
          },
        },
      },
    },
    handler: async (args: unknown) => {
      if (context.finished || context.finishing) {
        throw new Error('This scheduled run has already finished. Use edit_scheduled_result for a user follow-up.');
      }
      const publication = validatePublication(context, args);
      const operation = (context.pendingPublications ?? Promise.resolve()).then(async () => {
        const generated = renderPublication(context, publication);
        await persistScheduledCanvas(context, current => mergeIntoCanvas(context.generatedBaseline, current, generated));
        context.generatedBaseline = generated;
        context.publication = publication;
        return {
          status: publicationStatus(context, publication),
          summary: publicationSummary(context, publication),
          spaceId: context.spaceId,
        };
      });
      context.pendingPublications = operation.then(() => undefined, () => undefined);
      return operation;
    },
  };
}

// ── Finishing ────────────────────────────────────────────

/** Explain, in the space itself, a run without a complete result. */
function withNotice(content: string, result: FinishedResult, reasons: Iterable<string> = []): string {
  const canvas = splitCanvasDocument(content);
  const list = [...reasons].map(reason => `- ${inline(reason)}`).join('\n');
  return joinCanvasDocument({
    ...canvas,
    body: `${canvas.body.trimEnd()}\n\n## Scheduled run status\n\n**${scheduledRunLabels[result.status]}**: ${inline(result.summary)}\n`
      + (list ? `\n${list}\n` : ''),
  });
}

async function appendNotice(context: ScheduledResultContext, result: FinishedResult): Promise<void> {
  const base = context.publication ? renderPublication(context, context.publication, result.status) : context.initialBaseline;
  const generated = withNotice(base, result, context.blockedReasons);
  await persistScheduledCanvas(context, current => mergeIntoCanvas(context.generatedBaseline, current, generated));
  context.generatedBaseline = generated;
}

function notifyRun(title: string, result: FinishedResult, spaceId?: string): void {
  notifyScheduleProblem(`${title}: ${scheduledRunLabels[result.status]}`, result.summary, spaceId);
}

export function notifyScheduleProblem(title: string, body: string, spaceId?: string): void {
  showNotification({ title, body, silent: true }, () => {
    // Use the ordinary space route, not the legacy report/artifact window.
    if (spaceId) ipcMain.emit('canvas-window:open', undefined, { kind: 'space', id: spaceId, title: '' });
  });
}

/** Tell the user about a run that ended outside its agent's own turn: in its space, and with a notification. */
export async function reportFailedRun(
  run: { workspaceRoot: string; skillId: string; output: SkillSchedule['output']; spaceId?: string }, summary: string,
): Promise<void> {
  const result: FinishedResult = { status: 'failed', summary };
  // An old schedule's canvas holds its instructions, not its results.
  if (run.spaceId && run.output === 'canvas') await addRunNotice(run.workspaceRoot, run.spaceId, result);
  notifyRun((await getSkill(run.skillId))?.name ?? 'Scheduled skill', result, run.spaceId);
}

export async function addRunNotice(workspaceRoot: string, spaceId: string, result: FinishedResult): Promise<void> {
  try {
    const space = await getSpace(spaceId);
    if (!space?.folder) return;
    const filePath = path.join(resolveSpaceFolder(workspaceRoot, space.folder), 'canvas.md');
    await editDocument({ documentId: spaceId, filePath, workspace: workspaceRoot }, content => withNotice(content, result));
    scheduleAutoCommit(workspaceRoot);
  } catch (error) {
    console.error('[schedule] Could not explain the failure in its space:', error);
  }
}

/**
 * Settle a run whose result goes on the canvas. `started` is false when its
 * first prompt never reached the agent.
 */
export async function finishScheduledResult(context: ScheduledResultContext, error?: string, started = true): Promise<FinishedResult> {
  if (context.finishing) return context.finishing;
  if (context.finished) return context.finished;
  context.finishing = finalizeScheduledResult(context, error, started);
  return context.finishing;
}

async function finalizeScheduledResult(context: ScheduledResultContext, error: string | undefined, started: boolean): Promise<FinishedResult> {
  // Seal the publisher immediately, then drain accepted writes before handing
  // the canvas to a user's next turn.
  await context.pendingPublications;
  const { publication, invocation, workspaceRoot, spaceId } = context;
  const recorded = !invocation.manual && !!invocation.scheduleId;
  // Whoever launched a run that never started tries it again or reports it.
  if (error !== undefined && !started) return context.finished = { status: 'failed', summary: sentence(error) };

  const stop = error === undefined ? undefined : reasonRunStopped(invocation.runId);
  let failure = error === undefined ? undefined : stop?.summary ?? tryAgain(error);
  if (stop === INTERRUPTED && publication) {
    failure = undefined;
  } else if (stop && recorded) {
    const next = await failScheduledRun(workspaceRoot, invocation.scheduleId, invocation.runId, stop.summary, stop.attempts);
    if (next === 'retry') return context.finished = { status: 'failed', summary: stop.summary };
  }

  const status = failure !== undefined ? 'failed'
    : publication ? publicationStatus(context, publication)
      : context.blockedReasons.size ? 'needs-connection' : 'failed';
  const [firstReason] = context.blockedReasons;
  let summary = failure ?? (publication ? publicationSummary(context, publication)
    : firstReason ? `Nothing was saved. ${sentence(firstReason)}`
      : tryAgain('The agent finished without saving a result.'));
  if (publication && failure !== undefined) summary += ' The result it saved is still in this space.';
  const result: FinishedResult = { status, summary };
  context.finished = result;
  if (!publication || status === 'failed' || context.blockedReasons.size) {
    try {
      (await appendNotice(context, result));
    } catch (failed) {
      result.status = 'failed';
      result.summary = `whim couldn't save the run's status in its space. ${result.summary}`;
      console.error('[schedule] Could not save result status:', failed);
      notifyAllWindows('space:processed', { spaceId: context.spaceId });
    }
  }
  if (recorded) {
    try {
      (await completeScheduledRun(workspaceRoot, invocation.scheduleId, invocation.runId, { ...result, spaceId }));
    } catch (failed) {
      result.status = 'failed';
      result.summary = `whim couldn't record this run in its schedule. ${result.summary}`;
      console.error('[schedule] Could not complete schedule:', failed);
      try {
        (await appendNotice(context, result));
      } catch (noticeError) {
        console.error('[schedule] Could not save ledger failure notice:', noticeError);
        notifyAllWindows('space:processed', { spaceId: context.spaceId });
      }
    }
  }
  if (result.status !== 'empty' && stop !== INTERRUPTED) {
    notifyRun(extractMarkdownTitleInfo(context.initialBaseline)?.title ?? 'Scheduled result', result, spaceId);
  }
  return result;
}

/**
 * Settle a run of an old schedule. `published` tells whether it filed the
 * report it owed; undefined means its skill doesn't make reports. `repeatable`
 * is false for an agent that never asks, which may have changed things elsewhere.
 */
export async function finishReportRun(
  run: UnattendedRun,
  { error, published, started, repeatable }: { error?: string; published?: boolean; started: boolean; repeatable: boolean },
): Promise<void> {
  const { workspaceRoot, spaceId, blockedReasons, invocation: { scheduleId, runId } } = run;
  if (error !== undefined && !started) return;
  const stop = error === undefined ? undefined : reasonRunStopped(runId);
  const [firstReason] = blockedReasons;
  let result: FinishedResult;
  // A run that whim closing cut short still did its job if the report was already filed.
  if (error !== undefined && !(stop === INTERRUPTED && published)) {
    result = { status: 'failed', summary: stop?.summary ?? tryAgain(error) };
    const next = await failScheduledRun(workspaceRoot, scheduleId, runId, result.summary, repeatable ? stop?.attempts : 1);
    if (next !== 'failed' || stop === INTERRUPTED) return;
  } else {
    if (published === false) {
      result = firstReason
        ? { status: 'needs-connection', summary: `No report was published. ${sentence(firstReason)}` }
        : { status: 'failed', summary: tryAgain('The agent finished without publishing a report.') };
    } else {
      result = firstReason
        ? { status: 'partial', summary: `Some access was blocked. ${sentence(firstReason)}` }
        : { status: 'ready', summary: 'Finished.' };
    }
    await completeScheduledRun(workspaceRoot, scheduleId, runId, { ...result, spaceId });
    // A published report has its own notification.
    if (published || result.status === 'ready') return;
  }
  notifyRun((await getSpace(spaceId))?.description ?? 'Scheduled skill', result, spaceId);
}
