import type { SessionEvent } from '@microsoft/copilot-sdk';

/**
 * Runtime events a saved conversation keeps: what its chat shows, plus
 * `assistant.usage`, whose token counts feed the Activity view. Streaming and
 * progress events are left out, because a complete event always follows.
 */
export const TRANSCRIPT_EVENT_TYPES = [
  'user.message', 'assistant.message', 'assistant.reasoning', 'assistant.usage',
  'tool.execution_start', 'tool.execution_complete',
  'permission.requested', 'permission.completed', 'elicitation.requested', 'elicitation.completed',
  'subagent.started', 'subagent.completed', 'subagent.failed',
  'session.error',
] as const satisfies ReadonlyArray<SessionEvent['type']>;

const saved = new Set<string>(TRANSCRIPT_EVENT_TYPES);
/** What a sub-agent does belongs to its own view. These also concern the chat of the agent that started it. */
const fromSubagent = /^(subagent|permission|elicitation)\.|^assistant\.usage$/;

export interface TranscriptEvent {
  id: string;
  type: string;
  timestamp: string;
  payload: string;
}

/** Text put in front of the model by the runtime, a skill or another agent, rather than sent by the user. */
export function isHiddenMessage(message: { source?: string; isAutopilotContinuation?: boolean }): boolean {
  return message.isAutopilotContinuation === true || (message.source !== undefined && message.source !== 'user');
}

/** An event as it is saved, or null when the conversation does not keep it. */
export function toTranscriptEvent(event: SessionEvent): TranscriptEvent | null {
  if (!saved.has(event.type)) return null;
  if (event.type === 'user.message' && isHiddenMessage(event.data)) return null;
  const { id, type, timestamp, agentId } = event;
  // Copies of the text made for the model. Nothing reads them back.
  const { transformedContent: _transformed, encryptedContent: _encrypted, reasoningOpaque: _opaque, ...data } =
    event.data as Record<string, unknown>;
  if (!agentId || fromSubagent.test(type)) {
    return { id, type, timestamp, payload: JSON.stringify(agentId ? { ...data, agentId } : data) };
  }
  // Counted in the Activity view. The arguments are saved with the sub-agent.
  if (type === 'tool.execution_start') {
    return { id, type, timestamp, payload: JSON.stringify({ agentId, toolCallId: data.toolCallId, toolName: data.toolName }) };
  }
  return null;
}
