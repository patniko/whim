import type { AgentAnchor, AgentSession, CanvasAgentStateSnapshot } from '../shared/types';
import type { ChatMessage, SandboxDecision } from '../shared/chat-types';
import type { AgentListAllItem, AgentPendingInteractions, IpcCommandResult } from '../shared/ipc-contract';
import { SubagentTracker } from './subagent-service';
import { getCopilotClient, onCopilotStarted } from './ai';
import { getConfigValue } from './config';
import { AgentRegistry } from './agents/agent-registry';
import type { AgentRecord, AgentStatus } from './agents/agent-registry';
import { AgentNotifier } from './agents/agent-notifier';
import { AgentPersistence } from './agents/agent-persistence';
import { InteractionBroker } from './agents/interaction-broker';
import { deleteAgentSession, listAgentSummaries, getAgentSession, listAgentSessions, listAgentHistoryPage, isInitialized, removeRuntimeHistory, withWorkspaceContext } from './storage';
import type { AgentPageRequest, AgentPage, PageRequest, ChatHistoryPage } from '../shared/paging';
import type { AgentSummaryRow } from './paged-queries';
import { pageLimit, encodeCursor, decodeCursor } from './paged-queries';
import { subscribeWebRemoteEvents } from './web/event-hub';

// Import runner modules
import {
  abortRestoredCloudAgent,
  closeSession,
  disableRemoteControl,
  disableSandboxForSession,
  enableRemoteControl,
  finishScheduledAgent,
  initSdkRunner,
  isCloudSessionGone,
  launchRemoteSupervisor,
  resumeAgentSession,
  STILL_STARTING,
  STOPPED_SUMMARY,
} from './agents/sdk-runner';
import { currentFolder } from './agents/session-config';
import { loadRuntimeHistoryPage } from './agents/runtime-history-loader';
import { initCliRunner } from './agents/cli-runner';
import { initCommentWorkflow } from './agents/comment-workflow';
import { releaseCanvasInstances } from './canvas/canvas-lifecycle';
import { endCanvasRun } from './canvas/canvas-outcome';
import { RESTART_INTERRUPTION_SUMMARY } from './services/scheduled-run-recovery';

function fallbackAnchor(quote: string): AgentAnchor {
  return { quote, prefix: '', suffix: '' };
}

// ── Shared state ───────────────────────────────────────
const registry = new AgentRegistry();
const notifier = new AgentNotifier();
const persistence = new AgentPersistence();
const broker = new InteractionBroker(notifier, persistence);

export const subagentTracker = new SubagentTracker();

// Broadcast sub-agent changes to renderer
subagentTracker.onChange(parentAgentId => {
  notifier.notifyRenderer(`subagent:changed:${parentAgentId}`);
});

// ── Initialize runner modules with shared deps ─────────
initSdkRunner({ registry, notifier, persistence, broker, subagentTracker });
initCliRunner({ registry, persistence });
initCommentWorkflow({ registry, notifier, persistence, broker });

// ── Re-exports from SDK runner ─────────────────────────
export {
  cancelSubagent,
  disableRemoteControl,
  disableSandboxForSession,
  enableRemoteControl,
  getRemoteState,
  launchDocumentAgent,
  launchQuickAgent,
  messageSubagent,
  resetRemoteControl,
  sendChatMessage,
  setAgentModel,
  setAgentYolo,
} from './agents/sdk-runner';

// ── App-level remote control ──────────────────────────

type AppRemoteStatus = IpcCommandResult<'app:get-remote-status'>;

/** Sessions are shared one by one and never survive a restart, so this starts off every time. */
let appRemoteEnabled = false;
let appRemoteChange: Promise<unknown> = Promise.resolve();

const REMOTE_LIMIT_MS = 15_000;

/**
 * Share the workspace on GitHub, or stop sharing it. Turning it on starts an
 * agent that looks after the others, once, and shares the workers that are at
 * work. Turning it off covers every session that is shared, whatever it is doing.
 * Changes run one after another, so the last one asked for is the one that holds.
 */
export function setAppRemote(enabled: boolean): Promise<AppRemoteStatus | { error: string }> {
  const change = appRemoteChange.then(() => enabled ? shareWorkspace() : unshareWorkspace());
  appRemoteChange = change.catch(() => {});
  return change;
}

async function shareWorkspace(): Promise<AppRemoteStatus | { error: string }> {
  const workspace = getConfigValue('workspace');
  if (!workspace) return { error: 'Open a workspace first.' };

  const running = [...registry.values()].find(record => record.appRemoteSupervisor && record.session && !record.aborted);
  const launched = running ?? await launchRemoteSupervisor(workspace);
  if ('error' in launched) return launched;
  const { agentId } = launched;
  const shared = await shareWithinLimit(agentId);
  if ('error' in shared) {
    // Nobody can steer it, so it would only be in the way.
    if (!running) await deleteAgent(agentId).catch(error => console.error('[agent-service] Could not remove the remote supervisor:', error));
    return shared;
  }
  await Promise.all([...registry.values()].map(async record => {
    if (!isActive(record.status) || record.ephemeral || record.remote?.enabled) return;
    const result = await shareWithinLimit(record.agentId);
    if ('error' in result) console.error(`[agent-service] Could not share ${record.agentId}: ${result.error}`);
  }));
  return announceAppRemote(true);
}

async function shareWithinLimit(agentId: string): ReturnType<typeof enableRemoteControl> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<{ error: string }>(resolve => {
    timer = setTimeout(() => resolve({ error: 'GitHub did not answer. Check your connection and try again.' }), REMOTE_LIMIT_MS);
  });
  try {
    return await Promise.race([enableRemoteControl(agentId), tooLate]);
  } finally {
    clearTimeout(timer);
  }
}

async function unshareWorkspace(): Promise<AppRemoteStatus | { error: string }> {
  const results = await Promise.all([...registry.values()]
    .filter(record => record.remote?.enabled)
    .map(record => disableRemoteControl(record.agentId)));
  if (results.some(result => 'error' in result)) {
    return { error: 'Some workers can still be steered from GitHub. Try again, or stop them.' };
  }
  return announceAppRemote(false);
}

function announceAppRemote(enabled: boolean): AppRemoteStatus {
  appRemoteEnabled = enabled;
  const status = getAppRemoteStatus();
  notifier.notifyRenderer('app:remote-changed', status);
  return status;
}

/** Whether the workspace is shared, and the links of the workers that are. */
export function getAppRemoteStatus(): AppRemoteStatus {
  const shared = appRemoteEnabled ? [...registry.values()].filter(record => record.remote?.enabled && record.remote.url) : [];
  return { enabled: appRemoteEnabled, agents: shared.map(({ agentId, remote }) => ({ agentId, url: remote?.url })) };
}

// ── Re-exports from CLI runner ─────────────────────────
export { openAgentCli } from './agents/cli-runner';

// ── Re-exports from comment workflow ───────────────────
export { launchCommentAgent } from './agents/comment-workflow';

// ── Interaction passthrough ────────────────────────────

export function approveAgent(agentId: string, requestId: string, approved: boolean): void {
  broker.approveAgent(agentId, requestId, approved);
}

export function respondToUserInput(agentId: string, requestId: string, answer: string, wasFreeform: boolean): void {
  broker.respondToUserInput(agentId, requestId, answer, wasFreeform);
}

export function respondToElicitation(agentId: string, requestId: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, unknown>): void {
  broker.respondToElicitation(agentId, requestId, action, content);
}

/** Settle something the sandbox stopped. `disable` lets the whole session out of it, and with it everything it held back. */
export async function resolveSandboxBlock(
  agentId: string,
  requestId: string,
  decision: SandboxDecision,
): Promise<{ ok: true } | { error: string }> {
  if (decision === 'disable') return disableSandboxForSession(agentId);
  broker.resolveSandboxBlock(agentId, requestId, decision);
  return { ok: true };
}

// ── Agent lifecycle ────────────────────────────────────

const isActive = (status: string) => status === 'running' || status === 'waiting-approval';

/** How long an unreachable cloud session may hold up closing whim. */
const STOP_LIMIT_MS = 3_000;

/**
 * Let go of every agent, because whim is closing, updating or opening another
 * workspace. Agents at GitHub carry on, and are followed again later. Never
 * rejects: an agent that can't be stopped must not keep whim open.
 */
export async function stopWorkspaceAgents(): Promise<void> {
  await Promise.all([...registry.values()].map(async record => {
    const { agentId, session, status } = record;
    const isCloud = record.runLocation === 'cloud';
    // From here on its events are ignored. They would only say that it was stopped.
    record.aborted = true;
    if (isCloud && !record.ephemeral && record.phase !== 'starting') {
      broker.abandonPendingInteractions(record);
      return;
    }
    try {
      if (isActive(status)) {
        broker.clearPendingInteractions(record);
        record.status = 'failed';
        record.summary = RESTART_INTERRUPTION_SUMMARY;
        await finishScheduledAgent(record, RESTART_INTERRUPTION_SUMMARY);
        await persistence.updateStatus(record);
        // Closing the runtime stops the local ones.
        if (isCloud && session) await Promise.race([session.abort(), new Promise(resolve => { setTimeout(resolve, STOP_LIMIT_MS); })]);
      }
      // One that is done can still have sub-agents at work.
      await subagentTracker.trackParentEnded(agentId);
    } catch (error) {
      console.error(`[agent-service] Could not stop ${agentId} cleanly:`, error);
    }
  }));
}

/** Called only after session shutdown and producer drainage, before changing DBs. */
export function clearWorkspaceAgentState(): void {
  for (const record of registry.values()) {
    record.aborted = true;
    broker.abandonPendingInteractions(record);
    releaseCanvasInstances(record.agentId);
    endCanvasRun(record.agentId);
    subagentTracker.clearParent(record.agentId);
  }
  registry.clear();
  if (appRemoteEnabled) announceAppRemote(false);
}

/** Stop an agent because the user asked to. Rejects when it may still be running. */
export async function abortAgent(agentId: string): Promise<void> {
  const record = registry.get(agentId);
  const saved = await persistence.getSession(agentId);
  const current = record ?? saved;
  if (!current) return;
  const source = saved?.source ?? 'sdk';
  const isCloud = source === 'sdk' && (record?.runLocation ?? saved?.run_location) === 'cloud';
  // One at GitHub may still be running although whim lost track of it.
  if (!isActive(current.status) && !(isCloud && current.status === 'failed' && !record?.aborted)) return;

  const report = async (status: AgentStatus, summary: string) => {
    if (record) {
      Object.assign(record, { status, summary });
      await persistence.updateStatus(record);
    } else {
      await persistence.updateSessionStatus(agentId, status, summary);
    }
    notifier.notifyRenderer('agent:status-changed', {
      agentId, status, summary,
      spaceId: record?.spaceId ?? saved?.space_id ?? undefined,
      threadId: record?.commentContext?.threadId ?? saved?.comment_thread_id ?? undefined,
    });
  };
  const refuse = async (summary: string): Promise<never> => {
    await report(current.status, summary);
    throw new Error(summary);
  };

  if (source === 'cca') {
    const { stopCloudJobPoller } = await import('./cloud-agent-poller');
    stopCloudJobPoller(agentId);
    return report('failed', 'whim stopped following this job. It may still be running on GitHub.');
  }
  if (source === 'cli') return report('failed', 'whim stopped following this session. It may still be open in a terminal.');

  const mayStillRun = 'This cloud agent could not be reached, so it may still be running. Try again before you delete it.';
  if (!record) {
    if (isCloud && await abortRestoredCloudAgent(agentId) === 'retry') return refuse(mayStillRun);
    return report('failed', STOPPED_SUMMARY);
  }

  // From here on its events are ignored. They would only say that it was stopped.
  record.aborted = true;
  if (isCloud && record.phase === 'starting' && !record.session) {
    return refuse('This cloud agent is still starting. It stops as soon as it has started; you can delete it after that.');
  }
  try {
    await record.session?.abort();
  } catch (error) {
    if (isCloud && !isCloudSessionGone(error)) {
      record.aborted = false;
      return refuse(mayStillRun);
    }
    console.warn(`[agent-service] The session of ${agentId} did not stop cleanly:`, error);
  }
  broker.clearPendingInteractions(record);
  // An ephemeral agent only exists in its session. Without it, there would be
  // nothing left to read, or to continue.
  await (record.ephemeral ? subagentTracker.trackParentEnded(agentId) : closeSession(record));
  record.status = 'failed';
  record.summary = STOPPED_SUMMARY;
  await finishScheduledAgent(record, STOPPED_SUMMARY);
  await report(record.status, record.summary);
  if (record.commentContext) notifier.notifyRenderer('agent:presence-ended', { agentId, spaceId: record.spaceId });
}

/** Stop an agent and remove it with everything saved about it. Rejects when it may still be running. */
export async function deleteAgent(agentId: string): Promise<void> {
  await abortAgent(agentId);
  const record = registry.get(agentId);
  const saved = await persistence.getSession(agentId);
  if (record) {
    record.aborted = true;
    // One that had finished still has its session, ready for a follow-up.
    await closeSession(record);
    broker.clearPendingInteractions(record);
    notifier.notifyRenderer('agent:presence-ended', { agentId, spaceId: record.spaceId });
  }
  await deleteAgentSession(agentId);
  await removeRuntimeHistory(agentId);
  // The runtime keeps the conversation as well, and the Copilot CLI would go on
  // offering it. Sessions made in a terminal or running at GitHub aren't whim's.
  if (saved?.source === 'sdk' && saved.run_location !== 'cloud') {
    await getCopilotClient()?.deleteSession(saved.session_id).catch(error => {
      console.warn(`[agent-service] The runtime could not delete the session of ${agentId}:`, error);
    });
  }
  // Canvas and sub-agent bookkeeping is keyed by agent id, and would otherwise
  // stay behind for the life of the process.
  releaseCanvasInstances(agentId);
  endCanvasRun(agentId);
  subagentTracker.clearParent(agentId);
  registry.delete(agentId);
}

// ── Query functions ────────────────────────────────────

export async function listAgents(spaceId: string): Promise<AgentListAllItem[]> {
  if (spaceId === '__workspace__') return [];
  const rows = isInitialized() ? (await listAgentSessions(spaceId)).filter(row => row.space_id === spaceId) : [];
  const seen = new Set(rows.map(row => row.id));
  const items = rows.map(row => snapshotAgent(row, false));
  for (const record of registry.values()) {
    if (record.spaceId === spaceId && !seen.has(record.agentId)) items.push(snapshotAgent(ephemeralRow(record), false));
  }
  return items;
}

/** Whether an agent is at work in a space or on one of its pages. The database only knows the ones that are saved. */
export function isAgentWorkingIn(spaceId: string): boolean {
  return [...registry.values()].some(record => isActive(record.status)
    && (record.spaceId === spaceId || record.spaceId.startsWith(`__page__${spaceId}/`)));
}

export function getAgentSessionId(agentId: string): string | null {
  return registry.get(agentId)?.sessionId ?? null;
}

/** The folder an agent works in, which is where the files it mentions are. */
export async function getAgentWorkingDir(agentId: string): Promise<string | null> {
  const folder = registry.get(agentId)?.workingDir ?? (await persistence.getSession(agentId))?.working_dir;
  const workspaceRoot = getConfigValue('workspace');
  return folder && workspaceRoot ? currentFolder(folder, workspaceRoot) : null;
}

function snapshotAgent(row: AgentSummaryRow, preview: boolean): AgentListAllItem {
  const live = registry.get(row.id);
  const pending = broker.pendingApprovals(row.id)[0];
  const text = (value: string, limit: number) => preview ? value.slice(0, limit) : value;
  return {
    agentId: row.id, sessionId: row.session_id,
    status: live?.status ?? row.status,
    summary: text(live?.summary ?? row.summary, 300),
    selectedText: text(live?.selectedText ?? row.prompt, 160),
    quotedText: text(live?.commentContext?.quotedText ?? row.quoted_text ?? '', 160),
    anchor: preview ? fallbackAnchor('') : live?.anchor ?? fallbackAnchor(row.quoted_text ?? row.prompt),
    spaceId: live?.spaceId ?? row.space_id ?? '__workspace__', spaceTitle: row.space_title,
    createdAt: row.created_at,
    pendingApprovalId: pending?.requestId ?? null,
    pendingPermissionKind: pending?.permissionKind ?? null,
    pendingIntention: pending?.intention ?? null, pendingPath: pending?.path ?? null,
    source: row.source ?? 'sdk', personaHandle: row.persona_handle ?? null,
    yoloMode: live?.yoloMode ?? !!row.yolo_mode, sandboxed: live?.sandbox?.state === 'on',
    runLocation: live?.runLocation ?? row.run_location ?? 'local',
    model: live?.model ?? row.model ?? null,
  };
}

/** A row for an agent that has none in the database. */
function ephemeralRow(record: AgentRecord): AgentSummaryRow {
  return {
    id: record.agentId, session_id: record.sessionId, space_id: record.spaceId,
    prompt: record.selectedText, summary: record.summary, status: record.status,
    source: 'sdk', persona_handle: record.personaHandle ?? null,
    quoted_text: record.commentContext?.quotedText ?? '', run_location: record.runLocation ?? 'local',
    yolo_mode: !!record.yoloMode, model: record.model ?? null, created_at: record.createdAt ?? '',
  };
}

export function listPendingInteractions(): AgentPendingInteractions {
  return broker.listPendingInteractions();
}

export async function getAgentDetail(agentId: string): Promise<AgentListAllItem | null> {
  const live = registry.get(agentId);
  const row = live?.ephemeral ? ephemeralRow(live) : isInitialized() ? await getAgentSession(agentId) : null;
  return row ? snapshotAgent(row, false) : null;
}

export async function listAgentsPage(request: AgentPageRequest = {}): Promise<AgentPage> {
  const limit = pageLimit(request);
  if (request.query !== undefined && (typeof request.query !== 'string' || request.query.length > 1024)) throw new Error('Invalid worker query');
  if (request.spaceId !== undefined && typeof request.spaceId !== 'string') throw new Error('Invalid space ID');
  if (request.includePages !== undefined && typeof request.includePages !== 'boolean') throw new Error('Invalid page inclusion flag');
  if (request.cursor !== undefined && (typeof request.cursor !== 'string' || request.cursor.length > 8192)) throw new Error('Invalid page cursor');
  const ephemeral = [...registry.values()].filter(record => record.ephemeral).map(ephemeralRow);
  const query = request.query?.toLowerCase() ?? '';
  const matching = ephemeral.filter(row => (!request.spaceId || row.space_id === request.spaceId
    || (request.includePages && row.space_id?.startsWith(`__page__${request.spaceId}/`)))
    && (!request.activeOnly || isActive(row.status))
    && (!query || row.prompt.toLowerCase().includes(query) || row.summary.toLowerCase().includes(query)))
    .sort((a, b) => a.id.localeCompare(b.id));
  const scope = JSON.stringify(['ephemeral-agents', request.query ?? '', request.spaceId ?? '', !!request.includePages, !!request.activeOnly]);
  const ephemeralCursor = request.cursor?.startsWith('ephemeral:');
  const page = isInitialized() ? await listAgentSummaries(ephemeralCursor ? { ...request, cursor: undefined, limit: 1 } : request)
    : { items: [], total: 0, nextCursor: null, counts: { running: 0, waiting: 0, completed: 0, failed: 0 } };
  for (const row of ephemeral) {
    const key = row.status === 'waiting-approval' ? 'waiting' : row.status;
    page.counts[key]++;
  }
  if (ephemeralCursor || (page.items.length === 0 && matching.length)) {
    const keys = ephemeralCursor ? decodeCursor(request.cursor!.slice('ephemeral:'.length), scope, 1) : null;
    const items = matching.filter(row => !keys || row.id.localeCompare(String(keys[0])) > 0).slice(0, limit + 1);
    const more = items.length > limit;
    if (more) items.pop();
    return {
      items: items.map(row => snapshotAgent(row, true)), total: page.total + matching.length, counts: page.counts,
      offset: page.total + (keys ? matching.filter(row => row.id.localeCompare(String(keys[0])) <= 0).length : 0),
      nextCursor: more ? `ephemeral:${encodeCursor(scope, [items[items.length - 1].id])}` : null,
    };
  }
  return {
    ...page, items: page.items.map(row => snapshotAgent(row, true)), total: page.total + matching.length,
    nextCursor: page.nextCursor ?? (matching.length ? `ephemeral:${encodeCursor(scope, [''])}` : null),
  };
}

function savedHistoryCursor(agentId: string, cursor: string | null): string | null {
  if (!cursor) return null;
  const keys = decodeCursor(cursor, `chat:${agentId}`, 1);
  if (!keys) throw new Error('Invalid history cursor');
  return encodeCursor(`save:${agentId}`, keys);
}

function savedHistoryWithNotice(agentId: string, page: ChatHistoryPage, replaced = false): ChatHistoryPage {
  const notice: ChatMessage = {
    id: `history-recovery:${agentId}`,
    type: 'session_event',
    eventType: 'info',
    message: `This worker's earlier messages may be incomplete.${replaced ? '' : ' Reopen this conversation to try again.'}`,
    timestamp: page.items[page.items.length - 1]?.timestamp ?? new Date().toISOString(),
  };
  const result: ChatHistoryPage = {
    ...page,
    total: page.total + 1,
    items: [...page.items, notice],
    nextCursor: savedHistoryCursor(agentId, page.nextCursor),
  };
  // An almost-full message still needs to remain accessible. In that case
  // page the saved rows after the notice, without mixing runtime ordinals.
  return Buffer.byteLength(JSON.stringify(result)) <= 4 * 1024 * 1024 ? result : {
    ...result, items: [notice], nextCursor: encodeCursor(`save:${agentId}`, [page.watermark + 1]),
  };
}

export async function getAgentHistoryPage(agentId: string, request: PageRequest = {}) {
  pageLimit(request);
  if (typeof agentId !== 'string' || !agentId) throw new Error('Invalid agent ID');
  if (request.cursor !== undefined && typeof request.cursor !== 'string') throw new Error('Invalid history cursor');
  if (!isInitialized()) throw new Error('No workspace is open');
  let record = registry.get(agentId);
  if (record?.ephemeral) {
    if (!record.session) throw new Error(STILL_STARTING);
    return loadRuntimeHistoryPage(agentId, record.session, true, request);
  }
  const persisted = await getAgentSession(agentId);
  const retainedRuntime = persisted?.source === 'sdk' || persisted?.source === 'cli';
  const runtimeId = record?.session?.sessionId ?? persisted?.session_id;
  if (request.cursor) {
    let savedKeys: ReturnType<typeof decodeCursor> = null;
    try {
      savedKeys = decodeCursor(request.cursor, `save:${agentId}`, 1);
    } catch { /* Validate the other two history cursor domains below. */ }
    if (savedKeys) {
      const page = await listAgentHistoryPage(agentId, {
        ...request, cursor: encodeCursor(`chat:${agentId}`, savedKeys),
      });
      return { ...page, total: page.total + 1, nextCursor: savedHistoryCursor(agentId, page.nextCursor) };
    }
    let mirrorCursor = false;
    try {
      decodeCursor(request.cursor, `chat:${agentId}`, 1);
      mirrorCursor = true;
    } catch (error) {
      if (!runtimeId) throw error;
      const keys = decodeCursor(request.cursor, `runtime:${agentId}:${runtimeId}`, 1);
      if (!keys || !Number.isSafeInteger(keys[0]) || Number(keys[0]) < 1)
        throw new Error('Invalid history cursor');
    }
    // Never switch sequence domains midway through paging a saved fallback.
    if (mirrorCursor) {
      return listAgentHistoryPage(agentId, request);
    }
  }
  const page = await listAgentHistoryPage(agentId, request.cursor ? { limit: 1 } : request);
  const needsLiveAttachment = !record && persisted?.source === 'sdk'
    && persisted.run_location === 'cloud' && isActive(persisted.status);
  // Not the ones at GitHub that went on without whim: see `prepareHistoryMirror`.
  const complete = page.complete && !page.runtimeSessionId && !needsLiveAttachment;
  const needsRuntime = !!record?.runtimeHistory || !!request.cursor || (persisted && !complete && (
    page.watermark === 0 || page.runtimeSessionId === persisted.session_id
    || (retainedRuntime && !record && !page.runtimeSessionId)
  ));
  if (!needsRuntime && !needsLiveAttachment) {
    return page.runtimeSessionId ? savedHistoryWithNotice(agentId, page, true) : page;
  }
  try {
    if (!record) {
      await resumeAgentSession(agentId, { allowRestart: false });
      record = registry.get(agentId);
    }
    if (!record?.session) throw new Error(STILL_STARTING);
    if (!needsRuntime) return savedHistoryWithNotice(agentId, page, true);
    if (!record.runtimeHistory && persisted) await persistence.prepareHistoryMirror(persisted);
    record.runtimeHistory = true;
    const runtimePage = await loadRuntimeHistoryPage(agentId, record.session, false, request);
    if (runtimePage.total === 0 && page.total > 0) throw new Error('The runtime returned no retained conversation history.');
    return runtimePage;
  } catch (error) {
    if (request.cursor || page.total === 0) throw error;
    console.warn(`[agent-service] Retained history recovery failed for ${agentId}; keeping the saved transcript:`, error);
    return savedHistoryWithNotice(agentId, page);
  }
}

/** Minimal worker shape consumed by the system tray menu. */
export interface TrayWorker {
  agentId: string;
  status: AgentStatus;
  summary: string;
  selectedText: string;
  source: 'sdk' | 'cli' | 'cca';
  spaceId: string;
}

/**
 * Active workers for the tray menu: only `running` / `waiting-approval`, and
 * excluding internal workspace-level supervisors (`spaceId === '__workspace__'`)
 * so the menu shows user-meaningful workers only.
 */
export async function listTrayWorkers(): Promise<TrayWorker[]> {
  const rows = isInitialized() ? (await listAgentSummaries({ limit: 50, activeOnly: true })).items : [];
  const items = new Map(rows.map(row => [row.id, snapshotAgent(row, true)]));
  for (const record of registry.values()) {
    if (isActive(record.status)) items.set(record.agentId, snapshotAgent(ephemeralRow(record), true));
  }
  return [...items.values()]
    .filter((a) => isActive(a.status) && a.spaceId !== '__workspace__')
    .slice(0, 50)
    .map((a) => ({
      agentId: a.agentId,
      status: a.status,
      summary: a.summary,
      selectedText: a.selectedText,
      source: a.source,
      spaceId: a.spaceId,
    }));
}

/**
 * Subscribe to changes that affect the active-worker list (status transitions
 * and completions). Reuses the main-process event mirror in `web/event-hub`,
 * which already carries `agent:status-changed` and `agent:completed`. Returns
 * an unsubscribe function.
 */
export function onAgentListChanged(listener: () => void): () => void {
  return subscribeWebRemoteEvents((event) => {
    if (event.channel === 'agent:status-changed' || event.channel === 'agent:completed') {
      listener();
    }
  });
}

/**
 * Settle the agents that were at work when whim closed. Call it once the
 * workspace is open. The ones on this computer went with it. The ones at GitHub
 * carried on, so they are followed again.
 */
export async function reconcileStaleAgents(): Promise<void> {
  let saved: AgentSession[];
  try {
    saved = await persistence.listSessions();
  } catch { return; /* DB not ready */ }
  for (const { id, status, source, run_location } of saved) {
    if (!isActive(status) || registry.has(id) || source === 'cca' || run_location === 'cloud') continue;
    try {
      // A terminal may still be open, but whim no longer hears when it closes.
      if (source === 'cli') await persistence.updateSessionStatus(id, 'completed', 'Opened in a terminal');
      else await persistence.updateSessionStatus(id, 'failed', RESTART_INTERRUPTION_SUMMARY);
    } catch (error) {
      console.warn(`[agent-service] Could not settle ${id} after the restart:`, error);
    }
  }
  await followCloudAgents();
}

// The workspace and Copilot start side by side, and following an agent takes both.
// Copilot may have been started for the workspace that was open before.
onCopilotStarted(() => {
  void withWorkspaceContext(followCloudAgents).catch(error => console.error('[agent-service] Could not look for running cloud agents:', error));
});

/** Follow the cloud agents again that kept working while whim was closed. */
async function followCloudAgents(): Promise<void> {
  if (!isInitialized() || !getCopilotClient()) return;
  for (const { id, status, source, run_location } of await persistence.listSessions()) {
    if (source !== 'sdk' || run_location !== 'cloud' || !isActive(status) || registry.has(id)) continue;
    try {
      await resumeAgentSession(id, { allowRestart: false });
    } catch (error) {
      console.warn(`[agent-service] Could not follow cloud agent ${id} again:`, error);
      // Otherwise it stays as it is: opening it tries again.
      if (!isCloudSessionGone(error)) continue;
      const summary = 'This cloud agent has ended, and its session is gone.';
      await persistence.updateSessionStatus(id, 'failed', summary);
      notifier.notifyRenderer('agent:status-changed', { agentId: id, status: 'failed', summary });
    }
  }
}

/** Coarse thread status for a *live* comment agent, mirroring the renderer's
 *  threadStatusForAgent so rehydrated and live state agree. */
function liveThreadStatus(record: AgentRecord): CanvasAgentStateSnapshot['status'] {
  if (record.status === 'failed') return 'failed';
  if (record.status === 'completed') return 'completed';
  if (record.status === 'waiting-approval' || broker.snapshotPendingInteractions(record.agentId).length > 0) {
    return 'waiting';
  }
  return record.phase === 'active' ? 'active' : 'starting';
}

/**
 * Snapshot the live + persisted state of every comment-thread agent bound to a
 * space, so a freshly mounted canvas — after in-app navigation, opening a
 * pop-out window, or an app restart — can rehydrate presence cursors, thread
 * status, and pending interactions instead of showing a dead canvas.
 *
 * One representative agent is returned per thread (the most recently created),
 * so a thread that was retried surfaces its latest attempt.  Status mapping:
 *   - a live agent still working            → active / waiting / starting
 *   - a cloud agent that survived a restart → active (it keeps running remotely
 *                                             and is resumable on click)
 *   - a local agent whose process is gone   → failed ("needs redeploy")
 *   - a completed agent                     → omitted (its reply is already
 *                                             persisted in the thread)
 *
 * Pending interactions are only present for agents still live in this process
 * (the broker holds them in memory); after a restart the array is empty.
 */
export async function getCanvasAgentState(spaceId: string): Promise<CanvasAgentStateSnapshot[]> {
  const unsaved = [...registry.values()].filter(record => record.ephemeral && record.spaceId === spaceId).reverse();
  const saved = isInitialized() ? (await listAgentSessions(spaceId)).filter(row => row.space_id === spaceId) : [];
  // Newest first, so the first agent of a thread is its latest attempt.
  const byThread = new Map<string, AgentSummaryRow>();
  for (const { threadId, row } of [
    ...unsaved.map(record => ({ threadId: record.commentContext?.threadId, row: ephemeralRow(record) })),
    ...saved.map(row => ({ threadId: row.comment_thread_id, row })),
  ]) {
    if (threadId && !byThread.has(threadId)) byThread.set(threadId, row);
  }

  const out: CanvasAgentStateSnapshot[] = [];
  for (const [threadId, row] of byThread) {
    const live = registry.get(row.id);
    const atGitHub = row.run_location === 'cloud' && isActive(row.status);
    const status = live ? liveThreadStatus(live) : atGitHub ? 'active' : row.status === 'completed' ? 'completed' : 'failed';
    if (status === 'completed') continue;
    out.push({
      agentId: row.id,
      threadId,
      personaHandle: row.persona_handle ?? '',
      status,
      summary: live?.summary ?? row.summary,
      ...(live?.commentContext ? { presenceAnchor: live.commentContext.anchor } : {}),
      pendingInteractions: broker.snapshotPendingInteractions(row.id),
    });
  }
  return out;
}
