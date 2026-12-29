import React, { useMemo, useState } from 'react';
import { X } from 'lucide-react';
import type { SubagentInfo } from '../../shared/subagent-types';
import type { ChatMessage } from '../../shared/chat-types';
import type { WhimAPI } from '../../shared/whim-api';
import { Dialog } from './Dialog';
import { plainFailure } from './failure-text';
import { MessageList } from './MessageList';
import { describeWork, subagentIcon, SUBAGENT_STATUS, useSubagent } from './subagents';

declare const whimAPI: WhimAPI;

interface SubagentDetailOverlayProps {
  parentAgentId: string;
  agentId: string;
  onClose: () => void;
}

function agentToMessages(agent: SubagentInfo): ChatMessage[] {
  const rows: ChatMessage[] = [];
  agent.turns.forEach((turn, index) => {
    const timestamp = new Date(turn.timestamp).toISOString();
    if (turn.inboundMessage) {
      rows.push({ id: `turn-${index}-in`, type: 'user', content: turn.inboundMessage.content, timestamp });
    }
    if (turn.response) {
      rows.push({ id: `turn-${index}`, type: 'assistant', content: turn.response, isStreaming: false, timestamp });
    }
  });
  for (const call of agent.toolCalls) {
    rows.push({
      id: `call-${call.toolCallId}`, type: 'tool_call', toolCallId: call.toolCallId, toolName: call.toolName,
      args: call.args, result: call.result, completed: call.completed, success: call.success, error: call.error,
      timestamp: new Date(call.startedAt).toISOString(),
    });
  }
  rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  if (agent.streamingContent) {
    rows.push({
      id: 'streaming', type: 'assistant', content: agent.streamingContent,
      isStreaming: agent.status === 'running', timestamp: new Date().toISOString(),
    });
  }
  return rows;
}

// Prompts always go to the worker's own chat, so none of these rows ever asks for an answer.
const noop = () => {};

export function SubagentDetailOverlay({ parentAgentId, agentId, onClose }: SubagentDetailOverlayProps) {
  const [ended, setEnded] = useState(false);
  const agent = useSubagent(parentAgentId, agentId, !ended);
  const active = agent?.status === 'running' || agent?.status === 'idle';
  if (agent && !active && !ended) setEnded(true);

  const [message, setMessage] = useState('');
  const [working, setWorking] = useState<'sending' | 'stopping'>();
  const [problem, setProblem] = useState('');
  const messages = useMemo(() => agent ? agentToMessages(agent) : [], [agent]);
  const failure = useMemo(() => agent?.status === 'failed'
    ? plainFailure(agent.error, 'This sub-agent stopped because of an error.') : '', [agent?.status, agent?.error]);

  const run = async (kind: 'sending' | 'stopping', action: () => Promise<{ success: boolean; error?: string }>, fallback: string) => {
    setWorking(kind);
    setProblem('');
    try {
      const result = await action();
      if (!result.success) setProblem(plainFailure(result.error, fallback));
      return result.success;
    } catch (error) {
      setProblem(plainFailure(error, fallback));
      return false;
    } finally {
      setWorking(undefined);
    }
  };
  const send = async () => {
    const text = message.trim();
    if (!text || !active || working) return;
    if (await run('sending', () => whimAPI.subagentAPI.write(parentAgentId, agentId, text), "Your message wasn't sent. Try again.")) {
      setMessage('');
    }
  };
  const stop = () => run('stopping', () => whimAPI.subagentAPI.cancel(parentAgentId, agentId), "This sub-agent couldn't be stopped. Try again.");

  const name = agent?.displayName || agent?.name || 'Sub-agent';
  const progress = agent?.progress;

  return (
    <Dialog label={`${name} details`} className="chat-subagent-overlay" onClose={onClose}>
      <header className="chat-subagent-overlay-header">
        <span aria-hidden="true">{subagentIcon(agent?.agentType)}</span>
        <span className="chat-subagent-overlay-name">{name}</span>
        {agent && <span className={`chat-subagent-overlay-status ${agent.status}`}>{SUBAGENT_STATUS[agent.status]}</span>}
        {active && (
          <button type="button" className="chat-subagent-overlay-stop" onClick={stop} disabled={!!working}>
            {working === 'stopping' ? 'Stopping…' : 'Stop'}
          </button>
        )}
        <button type="button" className="row-action" onClick={onClose} title="Close" aria-label="Close"><X size={16} aria-hidden /></button>
      </header>

      {agent && progress && (
        <div className="chat-subagent-overlay-stats">
          <span>{describeWork({
            durationMs: (agent.completedAt ?? Date.now()) - agent.startedAt,
            toolCalls: agent.totalToolCalls ?? progress.toolCallsCompleted,
            tokens: agent.totalTokens ?? progress.totalInputTokens + progress.totalOutputTokens,
            model: agent.model ?? progress.resolvedModel,
          })}</span>
          {active && progress.currentIntent && <span className="chat-subagent-intent">{progress.currentIntent}</span>}
        </div>
      )}
      {agent?.description && <div className="chat-subagent-overlay-description">{agent.description}</div>}

      <div className="chat-subagent-overlay-body">
        {agent === null
          ? <p className="chat-empty-state" role="alert">Details aren&apos;t available for this sub-agent.</p>
          : <MessageList messages={messages} emptyText={active ? 'Waiting for its first step…' : agent ? 'It left no messages.' : 'Loading…'}
              onApprovalRespond={noop} onUserInputRespond={noop} onElicitationRespond={noop} onSandboxResolve={noop} />}
      </div>

      {failure && <div className="chat-subagent-overlay-error" role="alert">{failure}</div>}
      {problem && <div className="chat-subagent-overlay-error" role="alert">{problem}</div>}
      {active && (
        <div className="chat-subagent-overlay-input-bar">
          <input
            type="text"
            className="chat-subagent-overlay-input"
            autoFocus
            aria-label="Message to this sub-agent"
            placeholder="Send it a message…"
            value={message}
            onChange={event => setMessage(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }}
          />
          <button type="button" className="chat-subagent-overlay-send" onClick={() => void send()} disabled={!!working || !message.trim()}>
            {working === 'sending' ? 'Sending…' : 'Send'}
          </button>
        </div>
      )}
    </Dialog>
  );
}
