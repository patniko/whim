import type { AgentSession } from '../../shared/types';

/** The summary of a worker that was still running when whim closed. */
export const RESTART_INTERRUPTION_SUMMARY = 'Interrupted, because whim closed';
/** What earlier versions wrote. */
const LEGACY_INTERRUPTION_SUMMARY = 'Session lost \u2014 app restarted';

export function isRestartInterruptedSession(agent: AgentSession | null): boolean {
  return agent?.status === 'failed' && agent.source === 'sdk' && agent.run_location === 'local'
    && (agent.summary === RESTART_INTERRUPTION_SUMMARY || agent.summary === LEGACY_INTERRUPTION_SUMMARY);
}

export function sentence(text: string): string {
  const trimmed = text.trim() || 'Something went wrong.';
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** What went wrong, and what the user can do about it. */
export function tryAgain(text: string): string {
  return `${sentence(text)} Choose Run now to try again.`;
}

/** Why whim itself ends a run, and how many attempts its occurrence may have. */
export interface RunStop {
  summary: string;
  attempts: number;
}

/** A run cut short by whim closing is tried once more. */
export const INTERRUPTED: RunStop = { summary: tryAgain('whim closed before this run finished.'), attempts: 2 };

const stops = new Map<string, RunStop>();
let closing = false;

/** While whim quits, updates or switches workspace, every run that ends was interrupted. */
export function setRunsInterrupted(value: boolean): void {
  closing = value;
}

/** Say why a run is being stopped, for as long as `stop` takes. Otherwise it reads as stopped by the user. */
export async function stopRunBecause(runId: string, reason: RunStop, stop: () => Promise<void>): Promise<void> {
  stops.set(runId, reason);
  try { await stop(); } finally { stops.delete(runId); }
}

export function reasonRunStopped(runId: string): RunStop | undefined {
  return stops.get(runId) ?? (closing ? INTERRUPTED : undefined);
}
