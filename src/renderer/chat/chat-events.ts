import type { ChatEvent, ChatMessage, SessionEventMessage, ToolCallMessage } from '../../shared/chat-types';
import type { AgentPendingInteractions } from '../../shared/ipc-contract';
import { applyStreamEvent, finalizeMessages } from './event-batch';
import { plainFailure } from './failure-text';
import { hasPendingInteraction, messageIdentity, settlePrompt, type PromptMessage } from './transcript-layout';

/** The tool name of a row that stands for a sub-agent rather than an ordinary call. */
export const SUBAGENT_ROW = '__subagent__';
const WORKER_ERROR = 'This worker stopped because of an error.';

let nextId = 1;
export function newRowId(): string {
  return `msg-${nextId++}`;
}
/** A row this window made up, which the saved conversation doesn't know. */
const isLocalRow = (message: ChatMessage) => message.id.startsWith('msg-');

/** Turns one event into transcript rows. Live events and those replayed after history loads take the same path. */
export function applyChatEvent(messages: ChatMessage[], event: ChatEvent, id: string, timestamp: string): ChatMessage[] {
  const note = (eventType: SessionEventMessage['eventType'], message: string): ChatMessage =>
    ({ id, type: 'session_event', eventType, message, timestamp });
  const addPrompt = (prompt: PromptMessage) =>
    messages.some(message => messageIdentity(message) === messageIdentity(prompt)) ? messages : [...messages, prompt];
  const updateCall = (update: (call: ToolCallMessage) => ToolCallMessage) => messages.map(message =>
    message.type === 'tool_call' && 'toolCallId' in event && message.toolCallId === event.toolCallId
      ? { ...message, ...update(message) } : message);

  switch (event.type) {
    case 'user.message': {
      const key = event.messageId ? `user:${event.messageId}` : id;
      if (messages.some(message => message.id === key)) return messages;
      // It may have been sent from here, with the reply that names its id still on the way. What the chat shows for it
      // can start with the @agent it was for.
      const mine = messages.find(message => message.type === 'user' && isLocalRow(message) && message.content.endsWith(event.content));
      return mine
        ? messages.map(message => message === mine ? { ...message, id: key } : message)
        : [...messages, { id: key, type: 'user', content: event.content,
            ...(event.attachments?.length ? { attachments: event.attachments } : {}), timestamp }];
    }
    case 'assistant.message_delta':
    case 'assistant.message':
    case 'assistant.reasoning_delta':
    case 'assistant.reasoning':
    case 'tool.progress':
      return applyStreamEvent(messages, event, id, timestamp);

    case 'tool.start':
      return messages.some(message => message.type === 'tool_call' && message.toolCallId === event.toolCallId)
        ? messages
        : [...messages, { id, type: 'tool_call', toolCallId: event.toolCallId, toolName: event.toolName,
            args: event.args, completed: false, timestamp }];
    case 'tool.complete':
      return updateCall(call => call.toolName === SUBAGENT_ROW && event.success
        // Starting a background sub-agent returns at once. Its own events say when it has finished.
        ? call
        : { ...call, completed: true, success: event.success, result: event.result, error: event.error });

    case 'subagent.started': {
      const call = messages.find((message): message is ToolCallMessage =>
        message.type === 'tool_call' && message.toolCallId === event.toolCallId);
      const args = { ...call?.args, name: event.name, displayName: event.displayName, description: event.description,
        agentType: event.name, agentId: event.agentId ?? call?.args.agentId };
      return call
        ? updateCall(row => ({ ...row, toolName: SUBAGENT_ROW, args }))
        : [...messages, { id, type: 'tool_call', toolCallId: event.toolCallId, toolName: SUBAGENT_ROW,
            args, completed: false, timestamp }];
    }
    case 'subagent.completed':
      return updateCall(call => ({ ...call, completed: true, success: event.cancelled ? undefined : true, args: { ...call.args,
        agentId: event.agentId ?? call.args.agentId, durationMs: event.durationMs, model: event.model,
        totalTokens: event.totalTokens, totalToolCalls: event.totalToolCalls } }));
    case 'subagent.failed':
      return updateCall(call => ({ ...call, completed: true, success: false, error: event.error,
        args: { ...call.args, agentId: event.agentId ?? call.args.agentId } }));

    case 'approval.needed':
      return addPrompt({ id, type: 'approval', requestId: event.requestId, agentId: event.agentId,
        permissionKind: event.permissionKind, intention: event.intention, path: event.path, detail: event.detail,
        responded: false, timestamp });
    case 'user_input.requested':
      return addPrompt({ id, type: 'user_input', requestId: event.requestId, agentId: event.agentId,
        question: event.question, choices: event.choices, allowFreeform: event.allowFreeform,
        responded: false, timestamp });
    case 'elicitation.requested':
      return addPrompt({ id, type: 'elicitation', requestId: event.requestId, agentId: event.agentId,
        message: event.message, requestedSchema: event.requestedSchema, mode: event.mode, url: event.url,
        elicitationSource: event.elicitationSource, responded: false, timestamp });
    case 'sandbox.blocked':
      return addPrompt({ id, type: 'sandbox_block', requestId: event.requestId, agentId: event.agentId,
        kind: event.kind, target: event.target, intention: event.intention, allowedDecisions: event.allowedDecisions,
        personaHandle: event.personaHandle, responded: false, timestamp });

    case 'approval.resolved':
      return settlePrompt(messages, event.requestId, { approved: event.approved });
    case 'user_input.resolved':
      return settlePrompt(messages, event.requestId, { answer: event.answer, wasFreeform: event.wasFreeform });
    case 'elicitation.resolved':
      return settlePrompt(messages, event.requestId, { action: event.action, content: event.content });
    case 'sandbox.resolved':
      return settlePrompt(messages, event.requestId, { decision: event.decision });
    case 'sandbox.disabled':
      return [...messages, note('info', 'Sandbox turned off for this worker.')];

    case 'session.restarted':
      return [...finalizeMessages(messages),
        note('info', 'The earlier session had ended, so whim started a new one with this conversation.')];
    case 'session.idle': {
      const rows = finalizeMessages(messages);
      const last = rows[rows.length - 1];
      const ended = last?.type === 'session_event' && last.eventType !== 'info';
      return ended ? rows : [...rows, note('completed', 'Completed')];
    }
    case 'session.error':
      return [...finalizeMessages(messages), note('error', plainFailure(event.message, WORKER_ERROR))];
    default:
      return messages;
  }
}

/** Applies events that arrived while history was loading. If the worker was stopped meanwhile, that stays the last word. */
export function replayBufferedEvents(
  messages: ChatMessage[], events: ChatEvent[], stopped?: SessionEventMessage,
): ChatMessage[] {
  const rows = events.filter(event => !stopped || event.type !== 'session.idle').reduce(
    (current, event) => applyChatEvent(current, event, newRowId(), new Date().toISOString()),
    messages.filter(message => message.id !== stopped?.id));
  return stopped ? [...finalizeMessages(reconcilePrompts(rows, [])), stopped] : rows;
}

/** Saved rows, with errors in words meant for people. */
export function fromHistory(items: ChatMessage[]): ChatMessage[] {
  return items.map(item => item.type === 'session_event' && item.eventType === 'error'
    ? { ...item, message: plainFailure(item.message, WORKER_ERROR) } : item);
}

/** The prompts one worker is blocked on right now, as rows. */
export function openPrompts(pending: AgentPendingInteractions, agentId: string): PromptMessage[] {
  const mine = <T extends { agentId: string }>(prompts: T[]) => prompts.filter(prompt => prompt.agentId === agentId);
  return replayBufferedEvents([], [
    ...mine(pending.approvals).map(prompt => ({ type: 'approval.needed' as const, ...prompt })),
    ...mine(pending.userInputs).map(prompt => ({ type: 'user_input.requested' as const, ...prompt })),
    ...mine(pending.elicitations).map(prompt => ({ type: 'elicitation.requested' as const, ...prompt })),
    ...mine(pending.sandboxBlocks).map(prompt => ({ type: 'sandbox.blocked' as const, ...prompt })),
  ]) as PromptMessage[];
}

/**
 * Leaves exactly the prompts in `open` answerable. Saved rows can carry the runtime's own request id, which answers
 * nothing, so a saved row that asks the same thing as an open prompt takes over its id. Any other is over.
 */
export function reconcilePrompts(messages: ChatMessage[], open: PromptMessage[]): ChatMessage[] {
  const left = [...open];
  const take = (matches: (prompt: PromptMessage) => boolean) => {
    const index = left.findIndex(matches);
    return index < 0 ? undefined : left.splice(index, 1)[0];
  };
  const exact = messages.map(message => hasPendingInteraction(message)
    ? take(prompt => messageIdentity(prompt) === messageIdentity(message)) : undefined);
  const rows = messages.map((message, index): ChatMessage => {
    if (!hasPendingInteraction(message)) return message;
    const prompt = exact[index] ?? take(candidate => question(candidate) === question(message));
    return prompt
      ? { ...prompt, id: message.id, timestamp: message.timestamp, sequence: message.sequence }
      : { ...message, responded: true };
  });
  return [...rows, ...left];
}

function question(prompt: PromptMessage): string {
  switch (prompt.type) {
    case 'approval': return JSON.stringify([prompt.type, prompt.permissionKind, prompt.intention, prompt.path]);
    case 'user_input': return JSON.stringify([prompt.type, prompt.question]);
    case 'elicitation': return JSON.stringify([prompt.type, prompt.message]);
    case 'sandbox_block': return JSON.stringify([prompt.type, prompt.kind, prompt.target]);
  }
}
