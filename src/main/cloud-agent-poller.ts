import * as fs from 'fs';
import * as path from 'path';
import { BrowserWindow } from 'electron';
import { v4 as uuid } from 'uuid';
import { splitComments } from '../shared/canvas-document';
import {
  getCloudJobStatus,
  getGitHubToken,
  getWorkspaceRepo,
  launchCloudAgentWithFallback,
  type CloudJobFallbackInfo,
  type CloudJobStatus,
} from './cloud-agent';
import {
  createAgentSession,
  getAgentSession,
  isInitialized,
  listAgentSessions,
  updateAgentSessionCcaResult,
  updateAgentSessionStatus,
} from './storage';
import { mirrorRendererEvent } from './web/event-hub';
import { observeProducer } from './producer-tasks';
import type { CloudJobPollResult } from '../shared/ipc-contract';

const POLL_INTERVAL_MS = 10_000;
const MAX_POLL_BACKOFF_MS = 5 * 60_000;
const RESTORE_RETRY_MS = 30_000;
/** GitHub also answers "not found" while a token lacks access, so a job only counts as gone once that persists. */
const MISSING_AFTER_ERRORS = 3;

interface PollState {
  agentId: string;
  owner: string;
  repo: string;
  jobId: string;
  token: string;
  timer: ReturnType<typeof setTimeout> | null;
  consecutiveErrors: number;
  stopped: boolean;
}

export interface LaunchTrackedCloudAgentOptions {
  spaceId: string | null;
  prompt: string;
  workspace: string;
  personaHandle?: string | null;
  displayPrompt?: string;
  quotedText?: string;
  threadId?: string | null;
}

const activePollers = new Map<string, PollState>();
let restoreRetryTimer: ReturnType<typeof setTimeout> | null = null;

function notifyAllWindows(channel: string, ...args: any[]): void {
  mirrorRendererEvent(channel, ...args);
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, ...args);
  }
}

function parseRepository(repository: string | null | undefined): { owner: string; repo: string } | null {
  if (!repository) return null;
  const slash = repository.indexOf('/');
  if (slash <= 0 || slash === repository.length - 1) return null;
  return { owner: repository.slice(0, slash), repo: repository.slice(slash + 1) };
}

function isTerminalStatus(status: string): boolean {
  return ['completed', 'succeeded', 'failed', 'error', 'cancelled'].includes(status);
}

function isCloudJobError(result: Awaited<ReturnType<typeof getCloudJobStatus>>): result is { error: string; missing?: boolean } {
  return typeof result.error === 'string';
}

function mapAgentStatus(status: CloudJobStatus): { status: 'running' | 'completed' | 'failed'; summary: string } {
  const cloudStatus = status.status;
  if (cloudStatus === 'completed' || cloudStatus === 'succeeded') {
    return {
      status: 'completed',
      summary: status.pullRequest?.url ? `Pull request: ${status.pullRequest.url}` : status.result || 'Finished without a pull request',
    };
  }
  if (cloudStatus === 'failed' || cloudStatus === 'error' || cloudStatus === 'cancelled') {
    return { status: 'failed', summary: status.error?.message || (cloudStatus === 'cancelled' ? 'Cancelled on GitHub' : 'Failed on GitHub') };
  }
  return { status: 'running', summary: status.result || 'Working on GitHub' };
}

function scheduleNextPoll(state: PollState, delayMs = POLL_INTERVAL_MS): void {
  if (state.stopped || activePollers.get(state.agentId) !== state) return;
  state.timer = setTimeout(async () => {
    await observeProducer(pollCloudJob(state));
  }, delayMs);
  state.timer.unref?.();
}

function reportTrackingError(state: PollState): void {
  const retrySeconds = Math.round(
    Math.min(POLL_INTERVAL_MS * 2 ** Math.max(0, state.consecutiveErrors - 1), MAX_POLL_BACKOFF_MS) / 1000,
  );
  notifyAllWindows('agent:status-changed', {
    agentId: state.agentId,
    status: 'running',
    summary: `Could not check this job on GitHub. Trying again in ${retrySeconds} seconds.`,
    trackingError: true,
  });
}

async function handlePollFailure(state: PollState, message: string, error?: unknown): Promise<void> {
  state.consecutiveErrors += 1;
  console.error(`[cloud-poller] Polling failure for ${state.jobId} (attempt ${state.consecutiveErrors}):`, error ?? message);

  // Refresh credentials periodically so a `gh auth login` or token rotation
  // can heal a live poller without requiring an app restart.
  if (state.consecutiveErrors % 3 === 0) {
    try {
      const refreshedToken = await getGitHubToken();
      if (refreshedToken) state.token = refreshedToken;
    } catch (refreshError) {
      console.warn(`[cloud-poller] Token refresh failed for ${state.jobId}:`, refreshError);
    }
  }
  if (state.stopped || activePollers.get(state.agentId) !== state) return;

  reportTrackingError(state);
  const delay = Math.min(POLL_INTERVAL_MS * 2 ** Math.max(0, state.consecutiveErrors - 1), MAX_POLL_BACKOFF_MS);
  scheduleNextPoll(state, delay);
}

async function pollCloudJob(state: PollState): Promise<void> {
  if (state.stopped || activePollers.get(state.agentId) !== state) return;

  try {
    const result = await getCloudJobStatus(state.owner, state.repo, state.jobId, state.token);
    if (state.stopped || activePollers.get(state.agentId) !== state) return;

    if (isCloudJobError(result)) {
      if (result.missing && state.consecutiveErrors >= MISSING_AFTER_ERRORS) {
        const summary = 'This job no longer exists on GitHub.';
        await updateAgentSessionStatus(state.agentId, 'failed', summary);
        stopCloudJobPoller(state.agentId);
        notifyAllWindows('agent:status-changed', { agentId: state.agentId, status: 'failed', summary });
        return;
      }
      await handlePollFailure(state, result.error);
      return;
    }

    state.consecutiveErrors = 0;
    await updateAgentSessionCcaResult(state.agentId, JSON.stringify(result));
    const mapped = mapAgentStatus(result);
    (await updateAgentSessionStatus(state.agentId, mapped.status, mapped.summary));
    notifyAllWindows('agent:status-changed', {
      agentId: state.agentId,
      status: mapped.status,
      summary: mapped.summary,
    });

    if (isTerminalStatus(result.status)) {
      stopCloudJobPoller(state.agentId);
      notifyAllWindows('agent:completed', { agentId: state.agentId, status: mapped.status });
      await answerComment(state.agentId, mapped.summary).catch(error => {
        console.error(`[cloud-poller] The outcome of ${state.jobId} could not be added to its comment thread:`, error);
      });
      return;
    }
    scheduleNextPoll(state);
  } catch (error) {
    if (state.stopped || activePollers.get(state.agentId) !== state) return;
    const message = error instanceof Error ? error.message : String(error);
    await handlePollFailure(state, message, error);
  }
}

/** Say how a job ended in the comment thread it was called from, as other agents do. */
async function answerComment(agentId: string, outcome: string): Promise<void> {
  const session = await getAgentSession(agentId);
  if (!session?.comment_thread_id || !session.space_id) return;
  const { replyInThread } = await import('./agents/comment-workflow');
  await replyInThread(session.space_id, session.comment_thread_id, `@${session.persona_handle}: ${outcome}`);
}

export async function startCloudJobPoller(
  agentId: string,
  owner: string,
  repo: string,
  jobId: string,
  token: string,
): Promise<void> {
  if (activePollers.has(agentId)) return;

  const state: PollState = {
    agentId,
    owner,
    repo,
    jobId,
    token,
    timer: null,
    consecutiveErrors: 0,
    stopped: false,
  };
  activePollers.set(agentId, state);
  await observeProducer(pollCloudJob(state));
}

export function stopCloudJobPoller(agentId: string): boolean {
  const state = activePollers.get(agentId);
  if (!state) return false;
  state.stopped = true;
  if (state.timer) clearTimeout(state.timer);
  activePollers.delete(agentId);
  return true;
}

/** Where a cloud job stands and its page on GitHub, also once it has finished or after a restart. */
export async function getCloudJobPollResult(agentId: string): Promise<CloudJobPollResult> {
  const session = await getAgentSession(agentId);
  if (session?.source !== 'cca') return { status: 'unknown' };
  const { status, pullRequest }: Partial<CloudJobStatus> = JSON.parse(session.cca_result_json ?? '{}');
  const repository = session.cca_effective_repository ?? session.cca_repository;
  return {
    status: status ?? session.status,
    url: pullRequest?.url ?? (repository ? `https://github.com/${repository}` : undefined),
    ...(pullRequest?.url ? { pullRequest: { url: pullRequest.url } } : {}),
  };
}

export function stopAllCloudPollers(): void {
  if (restoreRetryTimer) {
    clearTimeout(restoreRetryTimer);
    restoreRetryTimer = null;
  }
  for (const id of [...activePollers.keys()]) stopCloudJobPoller(id);
}

/**
 * A document as part of a prompt. The job works on GitHub from the repository,
 * which may not have the document, or not its latest version.
 */
export function quoteDocument(workspace: string, filePath: string): string {
  const { body } = splitComments(fs.readFileSync(filePath, 'utf-8'));
  return `Document (${path.relative(workspace, filePath)}):\n\n---\n${body}\n---`;
}

export async function launchTrackedCloudAgent(
  options: LaunchTrackedCloudAgentOptions,
): Promise<
  | { agentId: string; sessionId: string; jobId: string; fallback?: CloudJobFallbackInfo }
  | { error: string }
> {
  const repoInfo = await getWorkspaceRepo(options.workspace);
  if (!repoInfo) return { error: 'The Copilot cloud agent works on a GitHub repository, and this workspace is not connected to one. Add a GitHub remote named origin and try again.' };

  const token = await getGitHubToken();
  if (!token) return { error: 'Sign in to GitHub in Settings → Environment to use the Copilot cloud agent.' };

  const launch = await launchCloudAgentWithFallback(repoInfo.owner, repoInfo.repo, options.prompt, token);
  if ('error' in launch) return launch;
  const { result, fallback } = launch;
  const effective = fallback
    ? { owner: fallback.effectiveOwner, repo: fallback.effectiveRepo }
    : repoInfo;
  const agentId = uuid();
  const now = new Date().toISOString();
  const summary = fallback
    ? `Working on GitHub in your fork ${effective.owner}/${effective.repo}, because ${repoInfo.owner}/${repoInfo.repo} requires single sign-on`
    : 'Working on GitHub';

  (await createAgentSession({
    id: agentId,
    session_id: result.sessionId,
    space_id: options.spaceId,
    prompt: options.displayPrompt ?? options.prompt,
    status: 'running',
    summary,
    working_dir: options.workspace,
    source: 'cca',
    persona_handle: options.personaHandle ?? null,
    quoted_text: options.quotedText ?? null,
    comment_thread_id: options.threadId ?? null,
    run_location: 'cloud',
    cca_job_id: result.jobId,
    cca_repository: `${repoInfo.owner}/${repoInfo.repo}`,
    cca_effective_repository: `${effective.owner}/${effective.repo}`,
    cca_fallback_json: fallback ? JSON.stringify(fallback) : null,
    cca_result_json: JSON.stringify(result),
    created_at: now,
    updated_at: now,
  }));

  (await startCloudJobPoller(agentId, effective.owner, effective.repo, result.jobId, token));
  notifyAllWindows('agent:status-changed', {
    agentId,
    status: 'running',
    summary,
    fallback,
    spaceId: options.spaceId,
    threadId: options.threadId ?? null,
  });
  return { agentId, sessionId: result.sessionId, jobId: result.jobId, fallback };
}

export async function restoreActiveCloudPollers(): Promise<void> {
  if (restoreRetryTimer) {
    clearTimeout(restoreRetryTimer);
    restoreRetryTimer = null;
  }
  if (!isInitialized()) return;
  const active = (await listAgentSessions()).filter(
    (session) => session.source === 'cca' && (session.status === 'running' || session.status === 'waiting-approval'),
  );
  if (active.length === 0) return;

  let token: string | null = null;
  try {
    token = await getGitHubToken();
  } catch (error) {
    console.warn('[cloud-poller] GitHub token lookup failed during recovery:', error);
  }
  for (const session of active) {
    if (activePollers.has(session.id)) continue;
    const repository = parseRepository(session.cca_effective_repository ?? session.cca_repository);
    if (!session.cca_job_id || !repository) {
      const summary = 'whim cannot follow this job because an older version started it. It may still be running: check it on GitHub.';
      (await updateAgentSessionStatus(
        session.id,
        session.status,
        summary,
      ));
      notifyAllWindows('agent:status-changed', {
        agentId: session.id,
        status: session.status,
        summary,
        trackingError: true,
      });
      continue;
    }
    if (!token) {
      notifyAllWindows('agent:status-changed', {
        agentId: session.id,
        status: session.status,
        summary: 'Sign in to GitHub in Settings → Environment to keep following this job.',
        trackingError: true,
      });
      continue;
    }
    (await startCloudJobPoller(session.id, repository.owner, repository.repo, session.cca_job_id, token));
  }

  if (!token && active.some((session) => session.cca_job_id && parseRepository(session.cca_effective_repository ?? session.cca_repository))) {
    restoreRetryTimer = setTimeout(async () => {
      restoreRetryTimer = null;
      void restoreActiveCloudPollers().catch((error) => {
        console.warn('[cloud-poller] Deferred recovery failed:', error);
      });
    }, RESTORE_RETRY_MS);
    restoreRetryTimer.unref?.();
  }
}
