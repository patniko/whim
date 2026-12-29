import type { CopilotSession, SessionEvent } from '@microsoft/copilot-sdk';
import { v4 as uuid } from 'uuid';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import type { AgentChatEvent, AgentSession, LaunchDocumentAgentOptions } from '../../shared/types';
import type { IpcCommands } from '../../shared/ipc-contract';
import type { ChatEvent } from '../../shared/chat-types';
import { getCopilotClient } from '../ai';
import { getConfigValue, type AgentPersona } from '../config';
import { AgentRegistry, truncate } from './agent-registry';
import type { AgentRecord } from './agent-registry';
import { AgentNotifier } from './agent-notifier';
import { AgentPersistence } from './agent-persistence';
import { observeSession } from './session-events';
import { InteractionBroker } from './interaction-broker';
import { allowsWriting, createSandbox } from './sandbox-launch';
import {
  currentFolder,
  findPersona,
  LAUNCH_CANCELLED,
  openSession,
  resolveLinkedSkills,
  toAttachments,
  type SessionPlan,
} from './session-config';
import type { SubagentTracker } from '../subagent-service';
import { getCustomTools } from '../tools';
import { describeWorkerControl } from '../tools/worker-control';
import type { WhimToolContext } from '../tools/whim-tool-types';
import { getSpace, listSpaces, updateCanvasContent } from '../storage';
import { parseFrontmatter } from '../frontmatter';
import { isHiddenMessage, toTranscriptEvent } from '../transcript-events';
import { announceDocument, withDocumentFile } from '../canvas-watcher';
import { resolveRunCanvasConfig } from '../canvas/canvas-launch';
import {
  handleCanvasSessionEvent,
  initCanvasLifecycle,
  reconcileOpenCanvases,
} from '../canvas/canvas-lifecycle';
import { endCanvasRun, hasPublishedReport, reportCanvasRun } from '../canvas/canvas-outcome';
import { notifyCanvasRun } from '../canvas/canvas-notifier';
import {
  createScheduledResultContext,
  createPublishScheduledResultTool,
  createUnattendedRun,
  finishReportRun,
  finishScheduledResult,
} from '../services/scheduled-result';
import { readDocument } from '../storage';
import { resolveSpaceFolder, scheduleAutoCommit } from '../workspace';
import { splitComments } from '../../shared/canvas-document';
import { deriveMarkdownTitle } from '../../shared/markdown-title';
import { isScheduledResultDocument, ScheduledResultEditor, SCHEDULED_EDIT_PROMPT } from '../services/scheduled-result-editor';

const WORKSPACE = '__workspace__';

const RESULT_TOOLS = [
  'builtin:view', 'builtin:glob', 'builtin:grep', 'builtin:rg',
  'builtin:skill', 'builtin:tool_search_tool', 'mcp:*', 'custom:edit_scheduled_result',
];

async function restoreScheduledResultEditor(
  workspaceRoot: string, workingDir: string, spaceId: string | null, originalPrompt: string,
): Promise<ScheduledResultEditor | undefined> {
  if (!originalPrompt.startsWith('Scheduled skill:') || !spaceId
    || spaceId === '__workspace__' || workingDir === workspaceRoot) return undefined;
  const canvasPath = path.join(workingDir, 'canvas.md');
  if (!fs.existsSync(canvasPath)) return undefined;
  const content = await readDocument(canvasPath, workspaceRoot, true);
  return isScheduledResultDocument(content)
    ? new ScheduledResultEditor({ workspaceRoot, workingDir, spaceId })
    : undefined;
}

/** Persist the outcome before clearing the occurrence's unattended privileges. */
export async function finishScheduledAgent(record: AgentRecord, error?: string, legacyPublished?: boolean): Promise<AgentRecord['status']> {
  await record.scheduledResultEditor?.endTurn(error !== undefined);
  const started = record.phase !== 'starting';
  try {
    if (record.scheduledResult) {
      const result = (await finishScheduledResult(record.scheduledResult, error, started));
      record.summary = result.summary;
      if (result.status === 'failed' || result.status === 'needs-connection') record.status = 'failed';
    } else if (record.scheduledOccurrence) {
      await finishReportRun(record.scheduledOccurrence, {
        error, started, repeatable: !record.yoloMode,
        published: error === undefined ? legacyPublished : hasPublishedReport(record.agentId),
      });
    }
  } catch (failure) {
    record.status = 'failed';
    record.summary = "whim couldn't save the result of this scheduled run.";
    console.error(`[scheduler] Could not save the outcome of ${record.agentId}:`, failure);
  }
  delete record.scheduledResult;
  delete record.scheduledOccurrence;
  return record.status;
}

/**
 * Tell the user about a canvas run that has finished, once.
 *
 * Completion is observed here rather than at launch because the scheduler
 * reports success as soon as a run starts, which says nothing about whether a
 * report was ever produced.
 */
async function reportFinishedCanvasRun(
  agentId: string,
  spaceId: string | null | undefined,
): Promise<'published' | 'no-output' | null> {
  const result = reportCanvasRun(agentId);
  if (!result) return null;

  if (result.outcome === 'no-output') {
    console.warn(`[canvas] run ${agentId} finished without publishing an artifact (space ${result.spaceId})`);
    endCanvasRun(agentId);
    return 'no-output';
  }

  let label: string | undefined;
  try {
    label = spaceId ? (await getSpace(spaceId))?.description ?? undefined : undefined;
  } catch { /* DB may be unavailable during shutdown */ }

  notifyCanvasRun(result, label);
  endCanvasRun(agentId);
  return 'published';
}

/** Shown instead of "Completed" when a run owed a report and did not file one. */
const NO_REPORT_SUMMARY = 'Completed without a report';
const REFUSED_SUMMARY = "Ended, because you didn't allow a step";

/** Shared dependencies injected from agent-service at init time. */
let registry: AgentRegistry;
let notifier: AgentNotifier;
let persistence: AgentPersistence;
let broker: InteractionBroker;
let subagentTracker: SubagentTracker;

export function initSdkRunner(deps: {
  registry: AgentRegistry;
  notifier: AgentNotifier;
  persistence: AgentPersistence;
  broker: InteractionBroker;
  subagentTracker: SubagentTracker;
}): void {
  registry = deps.registry;
  notifier = deps.notifier;
  persistence = deps.persistence;
  broker = deps.broker;
  subagentTracker = deps.subagentTracker;

  // Closing an artifact window has to reach the runtime, so the lifecycle needs
  // a way back to the live session for a run.
  initCanvasLifecycle({
    getSession: (agentId: string) => registry.get(agentId)?.session as any,
  });
}

function notifyChat(record: AgentRecord, event: ChatEvent): void {
  notifier.notifyRenderer(`chat:event:${record.agentId}`, event);
}

function announceStatus(record: AgentRecord, extra: { trackingError?: boolean } = {}): void {
  notifier.notifyRenderer('agent:status-changed', {
    agentId: record.agentId,
    status: record.status,
    summary: record.summary,
    spaceId: record.spaceId,
    threadId: record.commentContext?.threadId,
    ...extra,
  });
}

/** What went wrong, without the name of the runtime's method that the connection puts in front. */
function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message.replace(/^Request \S+ failed with message: /, '') : fallback;
}

// ── Turns, one at a time ──────────────────────────────────────

interface TurnQueue {
  tail: Promise<void>;
  retry?: () => Promise<void>;
}
const turnQueues = new WeakMap<AgentRecord, TurnQueue>();

function queueAgentTurn<T>(record: AgentRecord, operation: () => Promise<T>): Promise<T> {
  let queue = turnQueues.get(record);
  if (!queue) {
    queue = { tail: Promise.resolve() };
    turnQueues.set(record, queue);
  }
  const current = queue;
  const result = current.tail.then(async () => {
    if (current.retry) {
      await current.retry();
      current.retry = undefined;
    }
    return operation();
  });
  // The caller observes the failure. The queue remains usable, but a failed
  // cleanup must be retried before any later send may cross the turn boundary.
  current.tail = result.then(() => undefined, () => undefined);
  return result;
}

function queueTurnCleanup(record: AgentRecord, steps: Array<() => Promise<void>>): Promise<void> {
  let next = 0;
  const finish = async () => {
    try {
      while (next < steps.length) {
        await steps[next]();
        next++;
      }
    } catch (error) {
      console.error(`[sdk-runner] Could not save the end of a turn of ${record.agentId}:`, error);
      notifyChat(record, { type: 'session.error', message: "whim couldn't save the end of this turn. It tries again when you send a message." });
      throw error;
    }
  };
  return queueAgentTurn(record, async () => {
    const queue = turnQueues.get(record)!;
    queue.retry = finish;
    await finish();
    queue.retry = undefined;
  });
}

// ── Launching ─────────────────────────────────────────────────

export type LaunchResult = { agentId: string; sessionId: string } | { error: string };

/** Summary of an agent the user stopped. */
export const STOPPED_SUMMARY = 'Stopped by user';

/**
 * Wait for a cloud session's remote worker to report `session.start` before
 * sending prompts. Until `hasSessionStarted` flips inside the runtime, calls
 * to `session.send` are silently swallowed (the runtime logs an error but
 * `sendForSchema` still resolves with a fresh messageId). See
 * copilot-agent-runtime: src/core/remote/remoteSession.ts:assertRemoteSessionStarted
 * and src/core/session.ts:sendForSchema (RemoteSession override).
 */
function waitForCloudSessionStart(session: CopilotSession, timeoutMs = 60_000): Promise<void> {
  const started = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error('The cloud agent did not start. Try again.'));
    }, timeoutMs);
    // The runtime emits session.start for a cloud session only once the remote
    // worker has connected. Local placeholder events don't fire this.
    const off = session.on('session.start', () => {
      clearTimeout(timer);
      off();
      resolve();
    });
  });
  // The launch may fail for another reason before anyone waits for this.
  started.catch(() => {});
  return started;
}

/** The record of an agent about to start as `persona`, or as a plain worker without one. */
export function newAgentRecord(
  persona: AgentPersona | undefined,
  details: Pick<AgentRecord, 'spaceId' | 'selectedText' | 'summary'> & Partial<AgentRecord>,
  chosen: { model?: string; yolo?: boolean } = {},
): AgentRecord {
  const agentId = uuid();
  const runLocation = persona?.runLocation === 'cloud' ? 'cloud' : 'local';
  const sandbox = createSandbox(persona, runLocation);
  return {
    agentId,
    sessionId: agentId,
    phase: 'starting',
    status: 'running',
    createdAt: new Date().toISOString(),
    anchor: { quote: '', prefix: '', suffix: '' },
    runLocation,
    ...(chosen.model ? { model: chosen.model } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...((chosen.yolo ?? persona?.yolo) ? { yoloMode: true } : {}),
    ...(persona ? { personaHandle: persona.handle } : {}),
    ...(persona?.ephemeral ? { ephemeral: true } : {}),
    ...details,
  };
}

/**
 * What the tools of workspace-level agents reach: every space, and other
 * workers. Not the ephemeral ones, whose work must not end up in a saved chat.
 */
const workspaceTools: Omit<WhimToolContext, 'agentId' | 'broker'> = {
  registry: {
    get: agentId => {
      const record = registry.get(agentId);
      return record?.ephemeral ? undefined : record;
    },
    values: () => [...registry.values()].filter(record => !record.ephemeral).values(),
  },
  getSpaces: async () => (await listSpaces()).map(({ id, description, body, status, folder }) => ({
    id, description, body, status, folder,
  })),
  setYoloMode: (agentId, enabled) => setAgentYolo(agentId, enabled),
  sendChatMessage: (agentId, prompt) => sendChatMessage(agentId, prompt),
  getTranscript: agentId => persistence.listChatEvents(agentId),
};

interface FirstMessage {
  prompt: string;
  attachments?: ReturnType<typeof toAttachments>;
}

/** The canvas a run works on, sent along with its first message. */
export function canvasAttachment(canvasPath: string, displayName = 'canvas.md'): ReturnType<typeof toAttachments> {
  return fs.existsSync(canvasPath) ? [{ type: 'file', path: canvasPath, displayName }] : [];
}

/**
 * Create the session of a new agent, save the agent, and send its first
 * message. Reports success only once the runtime has accepted that message.
 *
 * An agent that is already registered, as one started from a comment is, shows
 * while its session is being created and can be stopped in the meantime. Any
 * other one appears once its session exists.
 */
export async function startAgent(plan: SessionPlan, first: FirstMessage): Promise<LaunchResult> {
  const { record, workingDir } = plan;
  const { agentId } = record;
  const registered = registry.get(agentId) === record;
  try {
    const session = await openSession(plan, { broker, registry });
    record.sessionId = session.sessionId;
    record.session = session;
    if (record.aborted) {
      await stopCancelledLaunch(record, session);
      return { error: LAUNCH_CANCELLED };
    }
    const started = record.runLocation === 'cloud' ? waitForCloudSessionStart(session) : undefined;

    if (registered) {
      await persistence.updateSessionId(record);
    } else {
      registry.set(agentId, record);
      await persistence.createFromRecord(record, workingDir);
    }
    setupAgentEventListeners(session, record);
    void rememberModel(record, session);
    announceStatus(record);
    if (record.yoloMode) notifier.notifyRenderer('agent:yolo-changed', { agentId, enabled: true });
    if (record.commentContext) {
      const { personaHandle: handle, anchor, threadId } = record.commentContext;
      notifier.notifyRenderer('agent:presence-started', {
        agentId, spaceId: record.spaceId, persona: { name: handle, handle }, anchor, ...(threadId ? { threadId } : {}),
      });
    }
    // Remote control uploads the session, which an ephemeral agent promises not to do.
    if (getConfigValue('remoteAutoEnable') && !record.ephemeral) void shareNewAgent(agentId);

    await started;
    if (record.aborted) throw new Error(LAUNCH_CANCELLED);
    await session.send({
      prompt: first.prompt,
      ...(first.attachments?.length ? { attachments: first.attachments } : {}),
    });
    if (record.aborted) throw new Error(LAUNCH_CANCELLED);
    record.phase = 'active';
    return { agentId, sessionId: record.sessionId };
  } catch (error) {
    if (!record.aborted) console.error(`[sdk-runner] Launch failed for ${agentId}:`, error);
    endCanvasRun(agentId);
    await failLaunch(record, error).catch(failure => {
      console.error(`[sdk-runner] Could not record the failed launch of ${agentId}:`, failure);
    });
    return { error: errorMessage(error, 'Could not start the agent.') };
  }
}

/** Turn on remote control for a worker that has just started. Nobody waits for the answer, so a refusal is announced. */
async function shareNewAgent(agentId: string): Promise<void> {
  const result = await enableRemoteControl(agentId);
  if (!('error' in result)) return;
  console.error(`[sdk-runner] Could not turn on remote control for ${agentId}: ${result.error}`);
  notifier.notifyRenderer('agent:remote-changed', { agentId, enabled: false, remoteSteerable: false, error: result.error });
}

/** Remember the model a session really runs on, for its chat and for the next time it is resumed. */
async function rememberModel(record: AgentRecord, session: CopilotSession): Promise<void> {
  try {
    const { modelId } = await session.rpc.model.getCurrent();
    if (modelId) await saveModel(record, modelId);
  } catch (error) {
    console.warn(`[sdk-runner] Could not read the model of ${record.agentId}:`, error);
  }
}

async function saveModel(record: AgentRecord, model: string): Promise<void> {
  if (record.model === model) return;
  record.model = model;
  await persistence.updateModel(record);
  announceStatus(record);
}

/** Close the session of an agent. Its page on GitHub can't steer it any more from then on. */
export async function closeSession(record: AgentRecord): Promise<void> {
  try {
    await record.session?.disconnect();
  } catch (error) {
    console.warn(`[sdk-runner] The session of ${record.agentId} did not close cleanly:`, error);
  }
  record.session = undefined;
  await subagentTracker.trackParentEnded(record.agentId);
  if (record.remote?.enabled) setRemote(record, { enabled: false, remoteSteerable: false });
}

/** Stop a session nobody will use. False means a cloud worker may still be running. */
async function stopSession(record: AgentRecord, session: CopilotSession): Promise<boolean> {
  try {
    await session.abort();
  } catch {
    if (record.runLocation === 'cloud') return false;
  }
  await closeSession(record);
  return true;
}

/** The user stopped the agent while its session was being created, which has to be stopped as well. */
async function stopCancelledLaunch(record: AgentRecord, session: CopilotSession): Promise<void> {
  const stopped = await stopSession(record, session);
  // Stopping a local agent was reported right away. In the cloud it takes until
  // now to know whether it worked.
  if (record.runLocation !== 'cloud') return;
  await persistence.updateSessionId(record);
  if (stopped) {
    record.status = 'failed';
    record.summary = STOPPED_SUMMARY;
  } else {
    record.aborted = false;
    record.phase = 'active';
    record.summary = 'This cloud agent could not be stopped after it started. It may still be running: stop it again before you delete it.';
    setupAgentEventListeners(session, record);
  }
  await persistence.updateStatus(record);
  announceStatus(record, stopped ? {} : { trackingError: true });
}

async function failLaunch(record: AgentRecord, error: unknown): Promise<void> {
  const { agentId, session } = record;
  if (session && !record.aborted && !await stopSession(record, session)) {
    if (record.aborted) return;
    record.phase = 'active';
    record.summary = 'The first message could not be sent, and this cloud agent could not be stopped. It may still be running: stop it again before you delete it.';
    broker.clearPendingInteractions(record);
    await persistence.updateStatus(record);
    announceStatus(record, { trackingError: true });
    notifyChat(record, { type: 'session.error', message: record.summary });
    return;
  }
  // Nobody has seen an agent that never got a session, and one the user stopped
  // or deleted has been dealt with.
  if (registry.get(agentId) !== record || record.status === 'failed') return;

  const stoppedByUser = record.aborted === true;
  const reason = stoppedByUser ? STOPPED_SUMMARY : errorMessage(error, 'Unknown error');
  record.aborted = true;
  record.status = 'failed';
  record.summary = stoppedByUser ? reason : `Error: ${reason}`;
  await finishScheduledAgent(record, reason);
  broker.clearPendingInteractions(record);
  await persistence.updateStatus(record);
  announceStatus(record);
  if (!stoppedByUser) notifyChat(record, { type: 'session.error', message: reason });
  if (record.commentContext) notifier.notifyRenderer('agent:presence-ended', { agentId, spaceId: record.spaceId });
}

/**
 * Read a canvas for a run on it; empty when there is none yet. The hash leaves
 * out its comments, which change without the agent: the one it was called with
 * is often saved after it started.
 */
export function readCanvasFile(canvasPath: string): { content: string; hash: string } {
  try {
    const content = fs.readFileSync(canvasPath, 'utf-8');
    return { content, hash: crypto.createHash('md5').update(splitComments(content).body.trimEnd()).digest('hex') };
  } catch {
    return { content: '', hash: '' };
  }
}

type QuickLaunchOptions = NonNullable<IpcCommands['agent:quick-launch']['args'][2]>;

/** Launch an agent that works on the workspace, or on the folder chosen for it. */
export async function launchQuickAgent(
  prompt: string,
  workspaceRoot: string,
  persona?: AgentPersona,
  options: QuickLaunchOptions = {},
): Promise<LaunchResult> {
  const { workingDirectory: workingDir = workspaceRoot } = options;
  if (options.workingDirectory && !(path.isAbsolute(workingDir) && fs.existsSync(workingDir))) {
    return { error: `whim could not find the folder ${workingDir}. Choose another one.` };
  }
  let attachments: ReturnType<typeof toAttachments>;
  try {
    attachments = toAttachments(options.attachments);
  } catch (error) {
    return { error: errorMessage(error, 'An attached file could not be read.') };
  }
  const record = newAgentRecord(persona, {
    spaceId: WORKSPACE,
    selectedText: prompt,
    summary: persona ? `Starting as @${persona.handle}...` : 'Starting...',
  }, options);
  const result = await startAgent(
    { record, workingDir, persona, tools: getCustomTools(record, broker, workspaceTools) },
    { prompt, attachments },
  );
  if (options.remote && !('error' in result) && !getConfigValue('remoteAutoEnable')) void shareNewAgent(record.agentId);
  return result;
}

const SUPERVISOR_PROMPT = 'You are the remote management assistant for this workspace. Help the user manage their spaces and workers. Start by listing the current spaces and any active workers.';

/** Launch the agent the user steers from GitHub to look after the others. */
export function launchRemoteSupervisor(workspaceRoot: string): Promise<LaunchResult> {
  const record = newAgentRecord(undefined, {
    spaceId: WORKSPACE, selectedText: SUPERVISOR_PROMPT, summary: 'Starting...', appRemoteSupervisor: true,
  });
  return startAgent(
    { record, workingDir: workspaceRoot, tools: getCustomTools(record, broker, workspaceTools) },
    { prompt: SUPERVISOR_PROMPT },
  );
}

/** Launch an agent on a whole canvas, using the space folder as its working directory. */
export async function launchDocumentAgent(
  spaceId: string,
  workspaceRoot: string,
  spaceFolder: string,
  options: LaunchDocumentAgentOptions = {},
): Promise<LaunchResult> {
  const workingDir = resolveSpaceFolder(workspaceRoot, spaceFolder);
  const canvasPath = path.join(workingDir, 'canvas.md');
  const canvas = readCanvasFile(canvasPath);
  if (!canvas.content.trim()) return { error: 'This canvas is empty. Write what you want done, then run it.' };

  const { frontmatter } = parseFrontmatter<Record<string, unknown>>(canvas.content);
  const setting = (key: string) => typeof frontmatter[key] === 'string' ? frontmatter[key].trim() : '';
  const handle = 'personaHandle' in options ? (options.personaHandle || '').trim() : setting('preferred_agent');
  const persona = findPersona(handle);
  if (handle && !persona) return { error: `There is no agent @${handle}. Choose another agent for this canvas.` };
  const { scheduledRun } = options;
  const isScheduledResult = !!scheduledRun && scheduledRun.output !== 'legacy';
  if (persona && scheduledRun && (persona.runLocation === 'cca' || (isScheduledResult && persona.runLocation === 'cloud'))) {
    return { error: `Scheduled runs need an agent that works on this computer, and @${persona.handle} doesn't. Choose another agent.` };
  }
  const runPrompt = options.promptOverride?.trim() || setting('instructions')
    || 'Execute the instructions in the document. Ask me if you need any clarification.';

  if (persona?.runLocation === 'cca') {
    const { launchTrackedCloudAgent, quoteDocument } = await import('../cloud-agent-poller');
    return launchTrackedCloudAgent({
      spaceId,
      workspace: workspaceRoot,
      personaHandle: persona.handle,
      prompt: `${persona.instructions}\n\n${runPrompt}\n\n${quoteDocument(workspaceRoot, canvasPath)}`,
      displayPrompt: truncate(canvas.content, 500),
    });
  }

  try {
    const scheduledResult = isScheduledResult && scheduledRun
      ? await createScheduledResultContext({ workspaceRoot, workingDir, spaceId, invocation: scheduledRun })
      : undefined;
    const editor = scheduledResult ? new ScheduledResultEditor({ workspaceRoot, workingDir, spaceId }) : undefined;
    const record = newAgentRecord(persona, {
      spaceId,
      selectedText: truncate(scheduledResult ? `Scheduled skill: ${deriveMarkdownTitle(canvas.content)}` : canvas.content, 500),
      summary: scheduledResult ? 'Preparing the scheduled result...'
        : persona ? `Executing document as @${persona.handle}...` : 'Executing document...',
      canvasSnapshot: { path: canvasPath, hashBefore: canvas.hash },
      ...(scheduledResult ? { scheduledResult, scheduledResultEditor: editor } : {}),
      ...(scheduledRun
        ? { scheduledOccurrence: createUnattendedRun({ workspaceRoot, workingDir, spaceId, invocation: scheduledRun }) }
        : {}),
    }, scheduledResult ? { yolo: false } : {});
    if (scheduledResult && record.sandbox && !allowsWriting(record.sandbox, workingDir, canvasPath)) {
      return { error: `The sandbox of @${record.personaHandle} doesn't allow writing the result to this canvas.` };
    }
    const canvasConfig = resolveRunCanvasConfig({ workspaceRoot, workingDir, spaceId, agentId: record.agentId });
    if (canvasConfig?.run.scheduled) record.autoApproveCanvasTools = true;

    return await startAgent({
      record,
      workingDir,
      persona,
      context: `${scheduledResult
        ? `This initial turn is an unattended scheduled task. Produce the result directly on the space canvas using publish_scheduled_result. Do not ask questions or wait for approvals during that run. Follow-up behavior (only after the scheduled run finishes): ${SCHEDULED_EDIT_PROMPT}`
        : 'The user has pressed "Run" on their space document. Execute all instructions in the document below.'} The full document is also available as canvas.md in your working directory.

Invocation instructions:

---
${runPrompt}
---

Document:

---
${canvas.content}
---`,
      tools: scheduledResult && editor
        ? [createPublishScheduledResultTool(scheduledResult), editor.tool]
        : getCustomTools(record, broker),
      ...(scheduledResult && scheduledRun ? {
        availableTools: [...RESULT_TOOLS, 'custom:publish_scheduled_result'],
        onlyServers: scheduledRun.readOnlyServers,
      } : {}),
      skills: await resolveLinkedSkills(canvas.content, workspaceRoot),
      canvas: canvasConfig?.session,
    }, { prompt: runPrompt, attachments: canvasAttachment(canvasPath) });
  } catch (error) {
    return { error: errorMessage(error, 'Could not start the agent.') };
  }
}

// ── Follow-up messages, and bringing agents back ──────────────

const SESSION_EXPIRED = "This worker's session has expired. Start a new worker to continue.";
/** Said about an agent whose session does not exist yet. */
export const STILL_STARTING = 'This worker is still starting. Try again in a moment.';
/** Said about an agent from before whim restarted. Its session is only loaded again when it is needed. */
const NOT_LOADED = "This worker isn't running right now. Send it a message first.";

/** Whether the folder of an idle agent has moved. Its session can't follow: everything it runs fails from then on. */
function hasMoved({ status, workingDir, runLocation, ephemeral }: AgentRecord): boolean {
  const workspaceRoot = getConfigValue('workspace');
  return !!workingDir && !!workspaceRoot && !ephemeral && runLocation !== 'cloud'
    && status !== 'running' && status !== 'waiting-approval'
    && (!fs.existsSync(workingDir) || currentFolder(workingDir, workspaceRoot) !== workingDir);
}

/**
 * The live record of an agent, bringing back one the user stopped, one whose
 * folder has moved or one from before whim restarted. `restarted` means its
 * session was gone, and a new one carries on from the saved conversation.
 */
export async function reviveAgent(agentId: string): Promise<{ record: AgentRecord; restarted: boolean } | { error: string }> {
  const current = registry.get(agentId);
  const starting = current?.phase === 'starting' && current.status !== 'failed';
  const moved = !!current && hasMoved(current);
  if (current && !moved && (!current.aborted || starting)) return { record: current, restarted: false };
  if (current?.ephemeral && current.session) {
    // Nothing of it was saved, so stopping it left its session loaded.
    current.aborted = false;
    return { record: current, restarted: false };
  }
  try {
    if (current) {
      await queueAgentTurn(current, async () => { await current.scheduledResultEditor?.endTurn(true); });
      current.aborted = true;
      await closeSession(current);
      if (registry.get(agentId) === current) registry.delete(agentId);
    }
    const restarted = !registry.has(agentId) && await resumeAgentSession(agentId) === 'restarted';
    return { record: registry.get(agentId)!, restarted };
  } catch (error) {
    // Reviving it failed, but it should still be there to look at and try again.
    if (current && !registry.has(agentId)) registry.set(agentId, current);
    return { error: errorMessage(error, SESSION_EXPIRED) };
  }
}

/** Send a follow-up message to an agent. One that stopped, failed or finished goes back to work. */
export async function sendChatMessage(
  agentId: string,
  prompt: string,
  files?: ReadonlyArray<{ path: string; displayName?: string }>,
): Promise<{ error?: string; restarted?: boolean; messageId?: string }> {
  const revived = await reviveAgent(agentId);
  if ('error' in revived) return revived;
  const { record, restarted } = revived;
  try {
    return await queueAgentTurn(record, () => sendChatTurn(record, prompt, files, restarted));
  } catch {
    return { error: "whim couldn't save the end of the last turn, so your message wasn't sent. Try again." };
  }
}

async function sendChatTurn(
  record: AgentRecord,
  prompt: string,
  files: ReadonlyArray<{ path: string; displayName?: string }> | undefined,
  restarted: boolean,
): Promise<{ error?: string; restarted?: boolean; messageId?: string }> {
  const { session } = record;
  if (record.scheduledResult || record.scheduledOccurrence) {
    return { error: 'The scheduled run is still going. Wait for it to finish, then try again.' };
  }
  if (record.status === 'waiting-approval') return { error: 'This worker is waiting for your answer. Answer it first.' };
  if (!session || record.phase === 'starting') return { error: STILL_STARTING };

  const before = { status: record.status, summary: record.summary };
  let editing = false;
  try {
    const attachments = toAttachments(files);
    if (record.scheduledResultEditor) {
      await record.scheduledResultEditor.beginTurn();
      editing = true;
      if (record.aborted) throw new Error('This worker was stopped before your message was sent.');
    }
    record.status = 'running';
    record.refused = false;
    await persistence.updateStatus(record);
    announceStatus(record);
    if (restarted) {
      notifyChat(record, {
        type: 'session.restarted',
        message: 'Previous session expired — started a fresh session with context from the original conversation.',
      });
    }
    const messageId = await session.send({ prompt, ...(attachments.length ? { attachments } : {}) });
    return { messageId, ...(restarted ? { restarted: true } : {}) };
  } catch (error) {
    if (editing) await record.scheduledResultEditor?.endTurn(true);
    if (!record.aborted) {
      Object.assign(record, before);
      await persistence.updateStatus(record).catch(failure => {
        console.error(`[sdk-runner] Could not put back the status of ${record.agentId}:`, failure);
      });
      announceStatus(record);
    }
    return { error: errorMessage(error, 'Your message could not be sent.') };
  }
}

const resuming = new Map<string, { allowRestart: boolean; result: Promise<'resumed' | 'restarted'> }>();

/**
 * Load the session of an agent from before whim restarted, or of one that was
 * stopped. When that session is gone a new one carries on from the saved
 * conversation, unless `allowRestart` is false: reading history must not
 * replace a session that is only unavailable for now.
 */
export function resumeAgentSession(
  agentId: string,
  { allowRestart = true }: { allowRestart?: boolean } = {},
): Promise<'resumed' | 'restarted'> {
  const current = resuming.get(agentId);
  if (current && (current.allowRestart || !allowRestart)) return current.result;
  const result = (async () => {
    try {
      if (current) return await current.result;
    } catch { /* that attempt was not allowed to start a new session, and this one is */ }
    return resumeSaved(agentId, allowRestart);
  })().finally(() => {
    if (resuming.get(agentId)?.result === result) resuming.delete(agentId);
  });
  resuming.set(agentId, { allowRestart, result });
  return result;
}

async function resumeSaved(agentId: string, allowRestart: boolean): Promise<'resumed' | 'restarted'> {
  const saved = await persistence.getSession(agentId);
  const workspaceRoot = getConfigValue('workspace');
  if (!saved || !workspaceRoot) throw new Error(SESSION_EXPIRED);
  if (saved.source === 'cca') throw new Error('This worker runs on GitHub. Follow up on it there.');

  const isCloud = saved.run_location === 'cloud';
  const plan = await savedPlan(saved, workspaceRoot);
  const { record } = plan;
  // This acknowledgement must precede resume and its live subscriptions.
  // Otherwise a new suffix can make an unmirrored transcript look complete.
  record.runtimeHistory = await persistence.prepareHistoryMirror(saved);

  let session: CopilotSession;
  try {
    session = await openSession(plan, { broker, registry }, saved.session_id);
  } catch (error) {
    // Only the Copilot CLI can bring back a session it created itself.
    if (!allowRestart || saved.source !== 'sdk') throw error;
    console.warn(`[sdk-runner] The session of ${agentId} could not be loaded:`, error);
    if (isCloud && !isCloudSessionGone(error)) {
      throw new Error('This cloud agent could not be reached. Check your connection and try again.');
    }
    return restartSession(saved, workspaceRoot);
  }
  follow(record, session);
  // The runtime restores the canvases that were open before the app closed.
  // Adopting them means a window the user closes after a restart is still
  // reported back, instead of lingering in the runtime's projection.
  if (plan.canvas) {
    try { reconcileOpenCanvases(agentId, session.openCanvases); } catch { /* best-effort */ }
  }
  if (isCloud && record.status === 'running') {
    await catchUp(record, session);
    // It has been on GitHub all along. This finds its page there again.
    void enableRemoteControl(agentId).then(result => {
      if ('error' in result) console.warn(`[sdk-runner] Could not find ${agentId} on GitHub: ${result.error}`);
    });
  }
  return 'resumed';
}

function follow(record: AgentRecord, session: CopilotSession): void {
  record.sessionId = session.sessionId;
  record.session = session;
  registry.set(record.agentId, record);
  setupAgentEventListeners(session, record);
  void rememberModel(record, session);
}

/** Continue a conversation whose session is gone in a new one, which is told what was said. */
async function restartSession(saved: AgentSession, workspaceRoot: string): Promise<'restarted'> {
  const wasCloud = saved.run_location === 'cloud';
  // The machine at GitHub went with the session, so the new one runs here. What
  // was fine without asking over there is not on the user's own computer.
  const plan = await savedPlan({ ...saved, run_location: 'local', yolo_mode: !wasCloud && saved.yolo_mode }, workspaceRoot);
  const { record } = plan;
  const transcript = buildTranscriptReplayContent(await persistence.listChatEvents(record.agentId));
  plan.context = [plan.context, transcript
    ? 'Note: This is a continuation of a previous session that became unreachable. '
      + 'The transcript below captures what was discussed; pick up from where it left off and '
      + `address the most recent user request.\n\n--- previous conversation ---\n${transcript}\n--- end of transcript ---`
    : 'Note: This is a continuation of a previous session that expired. '
      + `The original request was: "${truncate(saved.prompt, 500)}". `
      + `The previous session summary was: "${truncate(saved.summary || 'No summary', 500)}". `
      + 'Continue helping from where things left off.',
  ].filter(Boolean).join('\n\n');

  const session = await openSession(plan, { broker, registry });
  follow(record, session);
  await persistence.updateSessionId(record);
  if (wasCloud) await persistence.updateYolo(record, false);
  return 'restarted';
}

/**
 * Rebuild the setup of a saved agent. Refuses when its agent definition is
 * gone, because then nobody knows any more what it was not allowed to do.
 */
async function savedPlan(saved: AgentSession, workspaceRoot: string): Promise<SessionPlan> {
  const persona = findPersona(saved.persona_handle);
  if (saved.persona_handle && !persona) {
    throw new Error(`This worker ran as @${saved.persona_handle}, and that agent no longer exists. Add it again in Settings, or start a new worker.`);
  }
  const workingDir = currentFolder(saved.working_dir || workspaceRoot, workspaceRoot);
  const runLocation = saved.run_location ?? 'local';
  if (runLocation === 'local' && !fs.existsSync(workingDir)) {
    throw new Error('The folder this worker worked in no longer exists. Start a new worker to continue.');
  }
  const sandbox = createSandbox(persona, runLocation);
  const active = saved.status === 'running' || saved.status === 'waiting-approval';
  const record: AgentRecord = {
    agentId: saved.id,
    sessionId: saved.session_id,
    phase: 'active',
    spaceId: saved.space_id || WORKSPACE,
    selectedText: saved.prompt,
    anchor: { quote: saved.quoted_text ?? '', prefix: '', suffix: '' },
    // Only what runs at GitHub or in a terminal carried on without whim.
    status: !active ? saved.status : saved.source === 'sdk' && runLocation === 'local' ? 'failed' : 'running',
    summary: saved.summary,
    runLocation,
    ...(saved.model ? { model: saved.model } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(saved.yolo_mode ? { yoloMode: true } : {}),
    ...(saved.persona_handle ? { personaHandle: saved.persona_handle } : {}),
  };
  if (record.spaceId === WORKSPACE) {
    return { record, workingDir, persona, tools: getCustomTools(record, broker, workspaceTools) };
  }

  record.scheduledResultEditor = await restoreScheduledResultEditor(workspaceRoot, workingDir, saved.space_id, saved.prompt);
  if (record.scheduledResultEditor) {
    return {
      record, workingDir, persona, context: SCHEDULED_EDIT_PROMPT,
      tools: [record.scheduledResultEditor.tool], availableTools: RESULT_TOOLS,
    };
  }
  if (saved.comment_thread_id) {
    // Dynamically import to avoid circular dependency
    const { restoreCommentPlan } = await import('./comment-workflow');
    return restoreCommentPlan(record, saved, workspaceRoot);
  }
  const canvasPath = path.join(workingDir, 'canvas.md');
  const canvas = readCanvasFile(canvasPath);
  record.canvasSnapshot = { path: canvasPath, hashBefore: canvas.hash };
  return {
    record,
    workingDir,
    persona,
    context: `The user started you on their canvas document, which is available as canvas.md in your working directory. You were asked to work on this:\n\n---\n${saved.prompt}\n---`,
    tools: getCustomTools(record, broker),
    skills: await resolveLinkedSkills(canvas.content, workspaceRoot),
    canvas: resolveRunCanvasConfig({ workspaceRoot, workingDir, spaceId: saved.space_id, agentId: record.agentId })?.session,
  };
}

/**
 * Find out what an agent at GitHub did while whim was closed: ask the user
 * again what it is still waiting for, or note that its turn has ended.
 */
async function catchUp(record: AgentRecord, session: CopilotSession): Promise<void> {
  try {
    const events = await session.getEvents();
    for (const event of events) {
      if (event.type === 'assistant.message' && !event.agentId && event.data.content) record.lastMessage = event.data.content;
    }
    const answered = new Set(events.map(event => event.type === 'permission.completed' ? event.data.requestId : ''));
    const open = events.flatMap(event => event.type === 'permission.requested' && !answered.has(event.data.requestId) ? [event.data] : []);
    for (const { requestId, permissionRequest } of open) {
      void broker.requestPermission(record, permissionRequest, {
        requestId, described: describeWorkerControl(permissionRequest, { broker, registry }),
      }).then(async decision => {
        const { result, decisionContext } = decision.kind === 'attributed' ? decision : { result: decision, decisionContext: undefined };
        if (result.kind !== 'no-result') await session.rpc.permissions.handlePendingPermissionRequest({ requestId, result, decisionContext });
      }).catch(error => console.error(`[sdk-runner] Could not pass on an answer to ${record.agentId}:`, error));
    }
    if (open.length === 0 && !(await session.rpc.metadata.activity()).hasActiveWork) await finishTurn(record);
  } catch (error) {
    console.warn(`[sdk-runner] Could not tell what ${record.agentId} did in the meantime:`, error);
  }
}

export function isCloudSessionGone(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /session (?:was )?not found|not found:.*session|session .*expired|session .*deleted/i.test(message);
}

/** Stop a cloud agent whim is not following, such as one from before a restart. */
export async function abortRestoredCloudAgent(agentId: string): Promise<'aborted' | 'missing' | 'retry'> {
  const saved = await persistence.getSession(agentId);
  const client = getCopilotClient();
  if (!saved || !client) return 'retry';
  try {
    await client.rpc.sessions.connect({ sessionId: saved.session_id });
    const session = await client.resumeSession(saved.session_id, { workingDirectory: saved.working_dir ?? undefined });
    await session.abort();
    await session.disconnect().catch(error => {
      console.warn(`[sdk-runner] Cloud agent ${agentId} was stopped, but its session could not be closed:`, error);
    });
    return 'aborted';
  } catch (error) {
    if (isCloudSessionGone(error)) return 'missing';
    console.warn(`[sdk-runner] Could not reach cloud agent ${agentId} to stop it:`, error);
    return 'retry';
  }
}

/** What was said and done. Usage and prompt rows share the transcript table, but only take up room. */
const CONVERSATION = /^(?:user\.message|assistant\.(?:message|reasoning)|tool\.execution_(?:start|complete)|session\.error)$/;

/**
 * Render the saved transcript as a Markdown conversation, so that a new session
 * can pick up where one that is gone left off. Null when there is nothing to tell.
 */
function buildTranscriptReplayContent(
  events: AgentChatEvent[],
  { maxBodyChars = 2000, maxEvents = 40 }: { maxBodyChars?: number; maxEvents?: number } = {},
): string | null {
  const conversation = events.flatMap(({ type, payload }) => {
    if (!CONVERSATION.test(type)) return [];
    try {
      const data = JSON.parse(payload) ?? {};
      // What a sub-agent did is not part of the conversation with the user.
      return data.agentId ? [] : [{ type, data }];
    } catch {
      return [];
    }
  });
  const lines = conversation.slice(-maxEvents).flatMap(({ type, data }) => {
    const text = (value: unknown, limit = maxBodyChars) => truncate(String(value ?? ''), limit);
    switch (type) {
      case 'user.message':
        return data.content ? [`**User:** ${text(data.content)}`] : [];
      case 'assistant.message':
        return data.content ? [`**Assistant:** ${text(data.content)}`] : [];
      case 'assistant.reasoning':
        return data.content ? [`*(Assistant reasoning: ${text(data.content, 400)})*`] : [];
      case 'tool.execution_start':
        return [`*(Tool call: \`${data.toolName ?? 'tool'}\` ${text(JSON.stringify(data.arguments ?? {}), 200)})*`];
      case 'tool.execution_complete':
        return [`*(Tool result ${data.success === false ? 'failed' : 'ok'}: ${text(toolResultText(data.result), 400)})*`];
      default:
        return data.message ? [`*(Previous session error: ${text(data.message, 200)})*`] : [];
    }
  });
  if (lines.length === 0) return null;
  const dropped = conversation.length - Math.min(conversation.length, maxEvents);
  if (dropped > 0) lines.unshift(`*(${dropped} earlier turn${dropped === 1 ? '' : 's'} omitted for brevity)*`);
  return lines.join('\n\n');
}

// ── What the user changes while an agent is there ─────────────

/** Change the model of an agent. One that is not running uses it from its next message on. */
export async function setAgentModel(agentId: string, model: string): Promise<{ error?: string }> {
  const record = registry.get(agentId);
  try {
    if (record && !record.aborted) {
      if (!record.session) return { error: STILL_STARTING };
      await record.session.setModel(model);
      await saveModel(record, model);
      return {};
    }
    if (!record && !await persistence.getSession(agentId)) return { error: SESSION_EXPIRED };
    if (record) record.model = model;
    await persistence.updateModel({ agentId, model });
    return {};
  } catch (error) {
    return { error: errorMessage(error, 'The model could not be changed.') };
  }
}

/** Turn automatic approval on or off for a worker. Turning it on also answers what it is already waiting for. */
export async function setAgentYolo(agentId: string, enabled: boolean): Promise<{ ok: true } | { error: string }> {
  const record = registry.get(agentId);
  if (!record) return { error: NOT_LOADED };
  record.yoloMode = enabled;
  await persistence.updateYolo(record, enabled);
  notifier.notifyRenderer('agent:yolo-changed', { agentId, enabled });
  if (enabled) broker.approveWaiting(agentId);
  return { ok: true };
}

/** Turn the sandbox off for the rest of a worker's session, and let run what it was holding back. */
export async function disableSandboxForSession(agentId: string): Promise<{ ok: true } | { error: string }> {
  const record = registry.get(agentId);
  if (!record?.sandbox || record.sandbox.state === 'off') return { ok: true };
  if (!record.session) return { error: STILL_STARTING };
  try {
    const { success } = await record.session.rpc.options.update({ permissions: { sandbox: { enabled: false } } });
    if (!success) throw new Error('The runtime refused to turn it off.');
  } catch (error) {
    console.error(`[sdk-runner] Could not turn off the sandbox of ${agentId}:`, error);
    return { error: 'The sandbox could not be turned off. Try again.' };
  }
  record.sandbox.state = 'off';
  notifyChat(record, { type: 'sandbox.disabled' });
  announceStatus(record);
  broker.releaseSandboxBlocks(agentId);
  return { ok: true };
}

// ── Session events ────────────────────────────────────────────

/** The agent is at work, whoever started the turn: this chat, a terminal, GitHub or the agent itself. */
async function markWorking(record: AgentRecord): Promise<void> {
  if (record.aborted) return;
  if (record.status === 'waiting-approval') {
    record.resumeStatus = 'running';
  } else if (record.status !== 'running') {
    record.status = 'running';
    await persistence.updateStatus(record);
    announceStatus(record);
  }
}

/** Tools that name a file without changing it. */
const READING_TOOLS = new Set(['view', 'grep', 'glob', 'rg', 'report_intent', 'ask_user']);

/** Flatten a tool result, which may be plain text or carry a longer version for display. */
function toolResultText(result: { content?: string; detailedContent?: string } | string | undefined): string {
  return typeof result === 'string' ? result : result?.detailedContent ?? result?.content ?? '';
}

function setupAgentEventListeners(session: CopilotSession, record: AgentRecord): void {
  const { agentId } = record;

  // The transcript is saved from the catch-all listener, and the chat needs the
  // position it was saved at. Both share one write.
  const saving = new WeakMap<object, Promise<number | undefined>>();
  const save = (event: SessionEvent): Promise<number | undefined> => {
    const existing = saving.get(event);
    if (existing) return existing;
    const row = toTranscriptEvent(event);
    const operation = row
      ? persistence.appendChatEvent(record, { event_id: row.id, type: row.type, timestamp: row.timestamp, payload: row.payload })
      : Promise.resolve(undefined);
    saving.set(event, operation);
    return operation;
  };

  observeSession(session, async (event: SessionEvent) => {
    if (record.aborted) return;
    try {
      await save(event);
    } catch (error) {
      console.error('[chat] Durable transcript append failed:', error);
      notifyChat(record, { type: 'session.error', message: "This conversation couldn't be saved. Keep whim open and try again." });
    }

    // Canvas instances are shared state: the agent opens and closes them while
    // the user closes windows, so both directions have to be reconciled or the
    // runtime keeps rehydrating canvases the user already dismissed.
    try {
      if (event.type.startsWith('session.canvas.')) handleCanvasSessionEvent(agentId, event);
    } catch { /* canvas reconciliation is best-effort */ }

    if (event.agentId) await trackSubagentEvent(record, event.agentId, event);
  });

  /** Listen to what the agent itself does. Its sub-agents' events arrive on the same stream. */
  const on = <T extends SessionEvent['type']>(
    type: T, handler: (event: Extract<SessionEvent, { type: T }>) => unknown,
  ) => observeSession(session, type, (event: Extract<SessionEvent, { type: T }>) => {
    if (!record.aborted && !event.agentId) return handler(event);
  });

  // Turns also start without whim: from the Copilot CLI, from GitHub, or when a
  // background sub-agent reports back. The first turn is whim's own launch.
  on('assistant.turn_start', () => {
    if (record.phase !== 'starting') return queueAgentTurn(record, () => markWorking(record));
  });

  on('user.message', async event => {
    const { content, messageId, attachments } = event.data;
    if (isHiddenMessage(event.data)) return;
    notifyChat(record, {
      type: 'user.message',
      content,
      attachments: attachments?.flatMap(attachment => attachment.type === 'file' || attachment.type === 'directory'
        ? [{ type: 'file' as const, name: attachment.displayName, path: attachment.path }] : []),
      messageId,
      eventId: event.id,
      sequence: await save(event),
    });
  });

  on('assistant.message_delta', event => {
    notifyChat(record, {
      type: 'assistant.message_delta', delta: event.data.deltaContent, messageId: event.data.messageId, eventId: event.id,
    });
  });

  on('assistant.message', async event => {
    const { content, messageId } = event.data;
    if (content) record.lastMessage = content;
    record.summary = truncate(content || 'Agent responded', 100);
    await persistence.updateStatus(record);
    announceStatus(record);
    notifyChat(record, { type: 'assistant.message', content, messageId, eventId: event.id, sequence: await save(event) });
  });

  on('assistant.reasoning_delta', event => {
    const { reasoningId, deltaContent } = event.data;
    notifyChat(record, { type: 'assistant.reasoning_delta', reasoningId, delta: deltaContent, eventId: event.id });
  });

  on('assistant.reasoning', async event => {
    const { reasoningId, content } = event.data;
    notifyChat(record, { type: 'assistant.reasoning', reasoningId, content, eventId: event.id, sequence: await save(event) });
  });

  on('tool.execution_start', async event => {
    const { toolCallId, toolName, arguments: args } = event.data;
    const canvas = record.canvasSnapshot;
    if (canvas && !READING_TOOLS.has(toolName) && JSON.stringify(args ?? '').includes(path.basename(canvas.path))) canvas.touched = true;
    record.summary = `Using ${toolName}...`;
    announceStatus(record);
    notifyChat(record, {
      type: 'tool.start', toolCallId, toolName, args: (args ?? {}) as Record<string, unknown>,
      eventId: event.id, sequence: await save(event),
    });
  });

  on('tool.execution_progress', event => {
    notifyChat(record, { type: 'tool.progress', toolCallId: event.data.toolCallId, message: event.data.progressMessage });
  });

  on('tool.execution_complete', async event => {
    const { toolCallId, success, error, result } = event.data;
    notifyChat(record, {
      type: 'tool.complete', toolCallId, result: toolResultText(result), success: success !== false,
      ...(error?.message ? { error: error.message } : {}),
      eventId: event.id, sequence: await save(event),
    });
  });

  on('session.model_change', event => saveModel(record, event.data.newModel));

  on('session.idle', () => finishTurn(record));

  on('session.error', event => queueTurnCleanup(record, [() => failTurn(record, event.data.message || 'Unknown error')]));

  on('session.remote_steerable_changed', event => {
    const { remoteSteerable } = event.data;
    setRemote(record, { enabled: false, ...record.remote, remoteSteerable });
  });

  // The runtime announces the page of a shared session on GitHub. A cloud
  // session has one from the start; a local one gets it with remote control.
  on('session.info', event => {
    const { infoType, url } = event.data;
    if (infoType !== 'remote' || !url || (record.remote?.enabled && record.remote.url === url)) return;
    setRemote(record, { enabled: true, remoteSteerable: record.remote?.remoteSteerable ?? true, url });
  });
}

/** Complete a turn: report it, save the outcome, and bring the canvas up to date. */
function finishTurn(record: AgentRecord): Promise<void> | undefined {
  const { agentId } = record;
  // A new session can go idle before its first message was accepted. That does
  // not complete the launch.
  if (record.phase === 'starting') return undefined;

  let alreadyEnded = false;
  let canvasOutcome: Awaited<ReturnType<typeof reportFinishedCanvasRun>>;
  const step = (run: () => Promise<void> | void) => async () => {
    if (!alreadyEnded && !record.aborted) await run();
  };
  return queueTurnCleanup(record, [async () => {
    // Whatever was still being asked has nobody waiting for the answer now.
    broker.expirePendingInteractions(record);
    if (record.aborted) return;
    // An error may have ended the turn before this.
    if (record.status === 'completed' || record.status === 'failed') {
      alreadyEnded = true;
      notifyChat(record, { type: 'session.idle' });
      return;
    }
    record.status = 'completed';
    record.summary = record.refused ? REFUSED_SUMMARY : 'Completed';
    canvasOutcome = await reportFinishedCanvasRun(agentId, record.spaceId);
    // A run that owed a report and filed none looks identical to a successful
    // one on the Workers tab. Say what actually happened instead.
    if (canvasOutcome === 'no-output') record.summary = NO_REPORT_SUMMARY;
  }, step(async () => {
    record.status = await finishScheduledAgent(record, undefined, canvasOutcome === null ? undefined : canvasOutcome === 'published');
    // The unattended run is over. Anything that happens next is somebody
    // typing, so the scheduled carve-out should no longer apply.
    record.autoApproveCanvasTools = false;
  }), step(() => persistence.updateStatus(record)), step(() => {
    if (record.status === 'failed') announceStatus(record);
    else notifier.notifyRenderer('agent:completed', { agentId, summary: record.summary });
    notifyChat(record, { type: 'session.idle' });
  }), step(async () => {
    const changedCanvas = await publishCanvasChange(record);
    if (!record.commentContext) return;
    // Dynamically import to avoid circular dependency
    const { handleCommentAgentCompletion } = await import('./comment-workflow');
    await handleCommentAgentCompletion(record, changedCanvas);
  })]);
}

/**
 * Index a canvas that changed during a turn, show it wherever it is open, and
 * keep it as a version. Nothing else does while no window has it open.
 * Resolves true when the agent changed it.
 */
async function publishCanvasChange({ spaceId, workingDir, canvasSnapshot: snapshot }: AgentRecord): Promise<boolean> {
  const workspace = getConfigValue('workspace');
  if (!snapshot || !workspace) return false;
  const { path: filePath, hashBefore, touched = false } = snapshot;
  snapshot.touched = false;
  return withDocumentFile(filePath, async () => {
    const { content, hash } = readCanvasFile(filePath);
    if (!hash || hash === hashBefore) return false;
    snapshot.hashBefore = hash;
    const isPage = spaceId.startsWith('__page__');
    announceDocument({ documentId: spaceId, workspace, filePath, folder: workingDir ?? null, ...(isPage ? {} : { spaceId }) }, content);
    scheduleAutoCommit(workspace);
    if (isPage) return touched;
    try {
      const { titleChanged, title } = await updateCanvasContent(spaceId, content);
      if (titleChanged) notifier.notifyRenderer('space:title-updated', { spaceId, title });
    } catch (error) {
      console.warn(`[sdk-runner] Could not index what changed in the canvas of ${spaceId}:`, error);
    }
    return touched;
  });
}

async function failTurn(record: AgentRecord, message: string): Promise<void> {
  broker.expirePendingInteractions(record);
  if (record.aborted) return;
  record.status = 'failed';
  record.summary = `Error: ${message}`;
  await finishScheduledAgent(record, message);
  await persistence.updateStatus(record);
  announceStatus(record);
  notifyChat(record, { type: 'session.error', message });
  if (record.commentContext) {
    notifier.notifyRenderer('agent:presence-ended', { agentId: record.agentId, spaceId: record.spaceId });
  }
  // A failed run may still have published before it broke; the user should
  // hear about work that survived rather than lose it to the failure.
  await reportFinishedCanvasRun(record.agentId, record.spaceId);
}

// ── Sub-agents ────────────────────────────────────────────────

/** Everything a sub-agent does arrives on its parent's stream, marked with its own id. */
async function trackSubagentEvent(record: AgentRecord, id: string, event: SessionEvent): Promise<void> {
  const parent = record.agentId;
  switch (event.type) {
    case 'subagent.started': {
      const { toolCallId, agentName, agentDisplayName, agentDescription, model } = event.data;
      await subagentTracker.trackStarted(parent, {
        agentId: id, toolCallId, agentName, agentDisplayName, agentDescription, model, ephemeral: record.ephemeral,
      });
      notifyChat(record, {
        type: 'subagent.started', toolCallId, agentId: id,
        name: agentName, displayName: agentDisplayName, description: agentDescription,
      });
      break;
    }
    case 'subagent.completed': {
      const { toolCallId, agentName, cancelled, durationMs, model, totalTokens, totalToolCalls } = event.data;
      await subagentTracker.trackFinished(parent, {
        agentId: id, status: cancelled ? 'cancelled' : 'completed', durationMs, model, totalTokens, totalToolCalls,
      });
      notifyChat(record, {
        type: 'subagent.completed', toolCallId, name: agentName, agentId: id, cancelled,
        durationMs, model, totalTokens, totalToolCalls,
      });
      break;
    }
    case 'subagent.failed': {
      const { toolCallId, agentName, error, durationMs, model, totalTokens, totalToolCalls } = event.data;
      await subagentTracker.trackFinished(parent, {
        agentId: id, status: 'failed', error, durationMs, model, totalTokens, totalToolCalls,
      });
      notifyChat(record, { type: 'subagent.failed', toolCallId, name: agentName, agentId: id, error });
      break;
    }
    case 'user.message':
      subagentTracker.trackInbound(parent, id, event.data.content);
      break;
    case 'assistant.message_delta':
      subagentTracker.trackStreamingDelta(parent, id, event.data.deltaContent);
      break;
    case 'assistant.message':
      await subagentTracker.trackMessage(parent, id, event.data.content, !event.data.toolRequests?.length);
      break;
    case 'assistant.intent':
      subagentTracker.trackIntent(parent, id, event.data.intent);
      break;
    case 'assistant.usage':
      subagentTracker.trackUsage(parent, id, event.data.inputTokens ?? 0, event.data.outputTokens ?? 0, event.data.model);
      break;
    case 'tool.execution_start':
      await subagentTracker.trackToolStart(parent, id, {
        toolCallId: event.data.toolCallId, toolName: event.data.toolName,
        args: (event.data.arguments ?? {}) as Record<string, unknown>,
      });
      break;
    case 'tool.execution_complete':
      await subagentTracker.trackToolComplete(parent, id, {
        toolCallId: event.data.toolCallId, success: event.data.success !== false,
        result: toolResultText(event.data.result), error: event.data.error?.message,
      });
      break;
  }
}

const SUBAGENT_ENDED = 'This sub-agent has ended, so it can no longer be reached.';

/** Send a message to a sub-agent that is at work, or that finished while its session is still loaded. */
export async function messageSubagent(parentAgentId: string, id: string, message: string): Promise<{ success: boolean; error?: string }> {
  const session = registry.get(parentAgentId)?.session;
  if (!session) return { success: false, error: SUBAGENT_ENDED };
  try {
    const { sent, error } = await session.rpc.tasks.sendMessage({ id, message });
    if (error) console.warn(`[subagent] ${id} did not take a message:`, error);
    return sent ? { success: true } : { success: false, error: SUBAGENT_ENDED };
  } catch (error) {
    return { success: false, error: errorMessage(error, 'The message could not be sent.') };
  }
}

export async function cancelSubagent(parentAgentId: string, id: string): Promise<{ success: boolean; error?: string }> {
  const session = registry.get(parentAgentId)?.session;
  if (!session) return { success: false, error: SUBAGENT_ENDED };
  try {
    const { cancelled } = await session.rpc.tasks.cancel({ id });
    return cancelled ? { success: true } : { success: false, error: SUBAGENT_ENDED };
  } catch (error) {
    return { success: false, error: errorMessage(error, 'The sub-agent could not be stopped.') };
  }
}

// ── Remote control ────────────────────────────────────────────

type RemoteState = { enabled: boolean; remoteSteerable: boolean; url?: string };

function setRemote(record: AgentRecord, state: RemoteState): RemoteState {
  record.remote = state;
  notifier.notifyRenderer('agent:remote-changed', { agentId: record.agentId, ...state });
  return state;
}

/** Share a worker's session on GitHub, where the user can follow and steer it. */
export async function enableRemoteControl(agentId: string): Promise<RemoteState | { error: string }> {
  const record = registry.get(agentId);
  if (!record) return { error: NOT_LOADED };
  if (record.ephemeral) return { error: 'This worker keeps no history, so it can\'t be shared on GitHub.' };
  if (!record.session) return { error: STILL_STARTING };
  try {
    const { url, remoteSteerable, started, warning } = await record.session.rpc.remote.enable({ mode: 'on' });
    if (started === false) return { error: warning || 'GitHub did not accept this worker. Check that remote control is allowed for your account.' };
    if (warning) console.warn(`[sdk-runner] Remote control of ${agentId}: ${warning}`);
    // The page can also be announced a moment later, see `session.info`.
    return setRemote(record, { enabled: true, remoteSteerable, url: url ?? record.remote?.url });
  } catch (error) {
    return { error: errorMessage(error, 'Remote control could not be turned on.') };
  }
}

export async function disableRemoteControl(agentId: string): Promise<{ ok: true } | { error: string }> {
  const record = registry.get(agentId);
  if (!record) return { error: NOT_LOADED };
  try {
    // A worker that was stopped has no session left to steer.
    await record.session?.rpc.remote.disable();
    setRemote(record, { enabled: false, remoteSteerable: false });
    return { ok: true };
  } catch (error) {
    return { error: errorMessage(error, 'Remote control could not be turned off.') };
  }
}

/** Whether a worker is shared right now, for a chat that opens after that changed. */
export function getRemoteState(agentId: string): RemoteState | { error: string } {
  const record = registry.get(agentId);
  if (!record) return { error: NOT_LOADED };
  return record.remote ?? { enabled: false, remoteSteerable: false };
}

/** Share a worker anew, for a link that stopped working. `changed` tells whether it got another link. */
export async function resetRemoteControl(agentId: string): Promise<RemoteState & { changed: boolean } | { error: string }> {
  const record = registry.get(agentId);
  if (!record) return { error: NOT_LOADED };
  if (!record.session) return { error: STILL_STARTING };
  const before = record.remote?.url;
  try {
    await record.session.rpc.remote.disable();
  } catch (error) {
    return { error: errorMessage(error, 'Remote control could not be turned off.') };
  }
  // Announced once, at the end, so that the link doesn't disappear in between.
  record.remote = undefined;
  const state = await enableRemoteControl(agentId);
  if ('error' in state) {
    setRemote(record, { enabled: false, remoteSteerable: false });
    return state;
  }
  return { ...state, changed: state.url !== before };
}
