import React, { useEffect, useMemo, useState } from 'react';
import type { SubagentStatus } from '../../../shared/subagent-types';
import { plainFailure } from '../failure-text';
import { describeWork, subagentIcon, SUBAGENT_STATUS, useSubagent } from '../subagents';

interface SubagentTileProps {
  parentAgentId: string;
  agentId?: string;
  name: string;
  description: string;
  agentType: string;
  /** ISO time its call was made. */
  startedAt: string;
  completed: boolean;
  success?: boolean;
  error?: string;
  durationMs?: number;
  model?: string;
  totalTokens?: number;
  totalToolCalls?: number;
  onOpenDetail?: (agentId: string) => void;
}

export function SubagentTile(props: SubagentTileProps) {
  const { parentAgentId, agentId, name, description, agentType, completed, success, onOpenDetail } = props;
  // The event that reports the end carries the totals. A reopened chat has only the saved details.
  const info = useSubagent(parentAgentId, completed && props.durationMs !== undefined ? undefined : agentId, !completed);
  const status: SubagentStatus = !completed ? info?.status ?? 'running'
    : success ? 'completed' : success === false ? 'failed' : 'cancelled';
  const running = status === 'running';

  const start = info?.startedAt ?? Date.parse(props.startedAt);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const duration = running ? Math.max(0, now - start)
    : props.durationMs ?? info?.durationMs ?? (info?.completedAt ? info.completedAt - info.startedAt : undefined);

  const progress = info?.progress;
  const tokens = props.totalTokens ?? info?.totalTokens
    ?? (progress && progress.totalInputTokens + progress.totalOutputTokens);
  const toolCalls = props.totalToolCalls ?? info?.totalToolCalls ?? progress?.toolCallsCompleted;
  const model = props.model ?? info?.model ?? progress?.resolvedModel;
  const error = props.error ?? info?.error;
  const failure = useMemo(() => status === 'failed' ? plainFailure(error, 'It stopped because of an error.') : '', [status, error]);
  const title = name || 'Sub-agent';
  const tone = running ? 'running' : status === 'failed' ? 'failed' : status === 'completed' ? 'success' : 'idle';

  return (
    <div className={`chat-subagent-tile border-${tone}`}>
      <div className="chat-subagent-header">
        <span className={`chat-subagent-icon ${running ? 'running' : ''}`} aria-hidden="true">{subagentIcon(agentType)}</span>
        {agentId && onOpenDetail ? (
          <button type="button" className="chat-subagent-name chat-subagent-open" title="Show details"
            onClick={() => onOpenDetail(agentId)}>
            {title}
          </button>
        ) : <span className="chat-subagent-name">{title}</span>}
        <span className={`chat-subagent-status status-${tone}`}>{SUBAGENT_STATUS[status]}</span>
      </div>

      {description && <div className="chat-subagent-description">{description}</div>}
      {failure && <div className="chat-subagent-error">{failure}</div>}

      <div className="chat-subagent-stats">
        <span>{describeWork({ durationMs: duration, toolCalls, tokens, model })}</span>
        {running && progress?.currentIntent && <span className="chat-subagent-intent">{progress.currentIntent}</span>}
      </div>
    </div>
  );
}
