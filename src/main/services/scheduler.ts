import {
  claimScheduledRun, completeScheduledRun, failScheduledRun, getAgentSession, getSkill, getSkillSchedule,
  importSkillSchedules, isInitialized, listSkills, listSkillSchedules, recordScheduledRunLaunch,
} from '../storage';
import { getConfigValue } from '../config';
import { observeProducer } from '../producer-tasks';
import { invokeSkill } from '../skill-invocation';
import type { AgentSession } from '../../shared/types';
import type { ScheduledRun, SkillSchedule } from '../../shared/skill-schedule';
import { notifyScheduleProblem, reportFailedRun } from './scheduled-result';
import { INTERRUPTED, isRestartInterruptedSession, setRunsInterrupted, stopRunBecause, tryAgain } from './scheduled-run-recovery';

const CHECK_INTERVAL_MS = 60_000;
/** Checks this far apart mean the computer was asleep in between. */
const ASLEEP_MS = 5 * CHECK_INTERVAL_MS;
const RUN_TIMEOUT_MS = 2 * 60 * 60_000;
/** How long one slow start may hold up the schedules after it. */
const LAUNCH_WAIT_MS = 2 * 60_000;
const LAUNCH_ATTEMPTS = 3;
const TIMED_OUT = { summary: tryAgain('Stopped after two hours without finishing.'), attempts: 1 };

let intervalId: ReturnType<typeof setInterval> | null = null;
let isChecking = false;
let generation = 0;
let pendingRecovery = false;
/** When the computer last woke up. A run gets its full time after that. */
let awakeSince = 0;
const launchingSchedules = new Set<string>();

/** main.ts starts this after the watcher's initial skill sync finishes. */
export async function startScheduler(): Promise<void> {
  stopScheduler();
  setRunsInterrupted(false);
  pendingRecovery = true;
  let lastCheck = Date.now();
  const check = () => {
    const now = Date.now();
    if (now - lastCheck > ASLEEP_MS) awakeSince = now;
    lastCheck = now;
    void observeProducer(checkAndRunDueSkills()).catch(reportError);
  };
  check();
  intervalId = setInterval(check, CHECK_INTERVAL_MS);
}

/** Called before running agents are stopped, so the runs they were doing are tried again later. */
export function stopScheduler(): void {
  generation++;
  pendingRecovery = false;
  awakeSince = 0;
  setRunsInterrupted(true);
  if (intervalId) clearInterval(intervalId);
  intervalId = null;
}

function reportError(error: unknown): void {
  console.error('[scheduler] Schedule processing failed:', error);
}

async function findAgent(run: ScheduledRun): Promise<{ agent: AgentSession | null; live: boolean }> {
  const agent = run.agentId ? await getAgentSession(run.agentId) : null;
  if (!agent || (agent.status !== 'running' && agent.status !== 'waiting-approval')) return { agent, live: false };
  const { getAgentSessionId } = await import('../agent-service');
  return { agent, live: !!getAgentSessionId(agent.id) || agent.run_location === 'cloud' };
}

function isExpired(run: ScheduledRun): boolean {
  // A start time far in the future means the clock was set back.
  return Math.abs(Date.now() - Math.max(Date.parse(run.startedAt), awakeSince)) >= RUN_TIMEOUT_MS;
}

/** Record a failure, and tell the user unless the run gets another attempt or its agent already did. */
async function failRun(workspace: string, schedule: SkillSchedule, run: ScheduledRun, summary: string, attempts = 1): Promise<void> {
  if (await failScheduledRun(workspace, schedule.id, run.id, summary, attempts) !== 'failed') return;
  await reportFailedRun({ workspaceRoot: workspace, skillId: schedule.skillId, output: schedule.output, spaceId: run.spaceId }, summary);
}

async function stopExpiredRun(workspace: string, schedule: SkillSchedule, run: ScheduledRun): Promise<void> {
  if (run.agentId) {
    const { abortAgent } = await import('../agent-service');
    await stopRunBecause(run.id, TIMED_OUT, () => abortAgent(run.agentId!));
    if ((await findAgent(run)).live) {
      throw new Error('Timed-out scheduled agent is still active; cancellation must finish before another run can start.');
    }
  }
  await failRun(workspace, schedule, run, TIMED_OUT.summary);
}

/** Settle a run nobody is working on any more. Resolves true while it is still going. */
async function reconcileRun(workspace: string, schedule: SkillSchedule, startup: boolean): Promise<boolean> {
  const run = schedule.lastRun;
  // A terminal occurrence no longer owns the agent's later interactive turns.
  if (run?.status !== 'running') return false;
  const { agent, live } = await findAgent(run);
  if (live) {
    if (isExpired(run)) await stopExpiredRun(workspace, schedule, run);
    return true;
  }
  if (agent?.status === 'completed') {
    // Canvas completion is owned by result delivery, never inferred from launch.
    if (schedule.output === 'canvas') {
      await failRun(workspace, schedule, run, tryAgain('The agent finished without saving a result.'));
    } else {
      await completeScheduledRun(workspace, schedule.id, run.id, { status: 'ready', summary: agent.summary || 'Finished.' });
    }
    return false;
  }
  const interrupted = isRestartInterruptedSession(agent);
  if (agent?.status === 'failed' && !interrupted) {
    await failRun(workspace, schedule, run, tryAgain(agent.summary?.replace(/^Error:\s*/, '') || 'The agent stopped before finishing.'));
    return false;
  }
  if (startup || interrupted) {
    // An agent that never asks may have changed things elsewhere, so its work isn't repeated.
    const repeatable = schedule.output === 'canvas' || !agent?.yolo_mode;
    await failRun(workspace, schedule, run, INTERRUPTED.summary, repeatable ? INTERRUPTED.attempts : 1);
    return false;
  }
  if (!isExpired(run)) return true;
  await failRun(workspace, schedule, run, TIMED_OUT.summary);
  return false;
}

async function launchRun(workspace: string, schedule: SkillSchedule, run: ScheduledRun): Promise<void> {
  let spaceId = run.spaceId;
  let error: string | undefined;
  try {
    const result = await invokeSkill({
      skillId: schedule.skillId, run: true, source: 'schedule', intent: schedule.intent,
      scheduledRun: {
        scheduleId: schedule.id, runId: run.id, scheduledAt: run.scheduledAt,
        output: schedule.output,
        timeZone: schedule.timeZone, readOnlyServers: schedule.readOnlyServers,
        spaceId: run.spaceId,
        previousSpaceId: schedule.lastResultRun?.spaceId,
        lastSuccessfulAt: schedule.lastSuccessfulRun?.completedAt,
      },
    });
    error = result.error;
    if ('space' in result) {
      spaceId = result.space.id;
      await recordScheduledRunLaunch(workspace, schedule.id, run.id, { spaceId, agentId: result.agent?.agentId });
    }
  } catch (cause) {
    reportError(cause);
    error = 'whim couldn\'t start this run.';
  }
  if (error) {
    await failRun(workspace, schedule, { ...run, spaceId }, tryAgain(error), LAUNCH_ATTEMPTS);
  } else if (isExpired(run)) {
    const current = await getSkillSchedule(workspace, schedule.skillId);
    if (current?.lastRun?.id === run.id && current.lastRun.status === 'running') await stopExpiredRun(workspace, schedule, current.lastRun);
  }
}

/** Synchronous disk claims plus this guard serialize the single local owner. */
export async function checkAndRunDueSkills(startup = false): Promise<void> {
  const workspace = getConfigValue('workspace');
  if (!workspace || !isInitialized() || isChecking) return;
  startup ||= pendingRecovery;
  pendingRecovery = false;
  isChecking = true;
  const currentGeneration = generation;
  const stopped = () => currentGeneration !== generation || getConfigValue('workspace') !== workspace;
  try {
    if (startup) await bringOverSchedules(workspace).catch(reportError);
    for (const schedule of await listSkillSchedules(workspace)) {
      if (stopped()) break;
      try {
        if (launchingSchedules.has(schedule.id) || await reconcileRun(workspace, schedule, startup) || !schedule.enabled) continue;
        // A missing skill keeps its schedule. Its folder may be back soon, such as after switching branches.
        if (stopped() || !await getSkill(schedule.skillId)) continue;
        const claimed = await claimScheduledRun(workspace, schedule.id);
        // Startup recovery picks up a claim that whim closing leaves behind.
        if (!claimed || stopped()) continue;
        launchingSchedules.add(schedule.id);
        const launch = observeProducer(launchRun(workspace, claimed.schedule, claimed.run))
          .catch(reportError)
          .finally(() => launchingSchedules.delete(schedule.id));
        await waitAtMost(launch, LAUNCH_WAIT_MS);
      } catch (error) {
        reportError(error);
      }
    }
  } finally {
    isChecking = false;
  }
}

async function bringOverSchedules(workspace: string): Promise<void> {
  const damagedCopy = await importSkillSchedules(workspace, await listSkills());
  if (!damagedCopy) return;
  notifyScheduleProblem('Set up your schedules again', `whim couldn't read the schedules saved on this computer. The damaged file is at ${damagedCopy}.`);
}

async function waitAtMost(task: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([task, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
}
