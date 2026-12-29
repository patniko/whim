import { useEffect, useState } from 'react';
import type { SubagentInfo, SubagentStatus } from '../../shared/subagent-types';
import type { WhimAPI } from '../../shared/whim-api';
import { backupPollIntervalMs, isWebRemote } from '../transport-mode';

declare const whimAPI: WhimAPI;

const ICONS: Record<string, string> = {
  explore: '🔍',
  'general-purpose': '🧠',
  task: '⚡',
  'rubber-duck': '🦆',
  'code-review': '📋',
  'configure-copilot': '⚙️',
};

export function subagentIcon(type: string | undefined): string {
  return (type && ICONS[type]) || '🤖';
}

export const SUBAGENT_STATUS: Record<SubagentStatus, string> = {
  running: 'Running',
  idle: 'Waiting',
  completed: 'Done',
  failed: 'Failed',
  cancelled: 'Stopped',
};

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 1) return '<1s';
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** "12s · 3 tool calls · 1.2K tokens · model", leaving out what isn't known. */
export function describeWork(work: { durationMs?: number; toolCalls?: number; tokens?: number; model?: string }): string {
  const { durationMs, toolCalls, tokens, model } = work;
  const count = !tokens ? '' : tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M`
    : tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K` : String(tokens);
  return [
    durationMs === undefined ? '' : formatDuration(durationMs),
    toolCalls ? `${toolCalls} tool call${toolCalls === 1 ? '' : 's'}` : '',
    count && `${count} tokens`,
    model,
  ].filter(Boolean).join(' · ');
}

/**
 * One sub-agent's details, `null` when there are none and `undefined` until they were read. While it is live they are
 * read again whenever something changes. Without an `agentId` nothing is read.
 */
export function useSubagent(
  parentAgentId: string, agentId: string | undefined, live: boolean,
): SubagentInfo | null | undefined {
  const [info, setInfo] = useState<SubagentInfo | null>();
  useEffect(() => {
    if (!parentAgentId || !agentId) return;
    let stopped = false;
    let reading = false;
    let changed = false;
    let wait: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      if (reading) { changed = true; return; }
      reading = true;
      try {
        const next = await whimAPI.subagentAPI.read(parentAgentId, agentId);
        if (!stopped) setInfo(next);
      } catch (error) {
        console.warn('[chat] Reading a sub-agent failed:', error);
        if (!stopped) setInfo(current => current ?? null);
      } finally {
        reading = false;
      }
      if (changed) { changed = false; schedule(); }
    };
    // Main already announces changes at most twice a second. Browsers pay for each read, so they wait longer.
    const schedule = () => {
      if (stopped || wait !== undefined) return;
      wait = setTimeout(() => { wait = undefined; void read(); }, isWebRemote() ? 2000 : 0);
    };
    void read();
    // The timer only covers an announcement that got lost.
    const timer = live ? setInterval(read, backupPollIntervalMs(2000)) : undefined;
    const unsubscribe = live ? whimAPI.subagentAPI.onChanged(parentAgentId, schedule) : undefined;
    return () => {
      stopped = true;
      clearTimeout(wait);
      clearInterval(timer);
      unsubscribe?.();
    };
  }, [parentAgentId, agentId, live]);
  return info;
}
