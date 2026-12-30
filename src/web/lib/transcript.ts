// Rows of a conversation on the phone: messages, tool calls and errors, from
// stored history and from live events. Both give a row the same id, so loading
// history again replaces rows instead of repeating them.
import type { ChatEvent, ChatMessage } from '../../shared/chat-types';

export function historyBubbles(messages: ChatMessage[]): Bubble[] {
  return messages.flatMap(message => historyBubble(message).map(bubble => ({ ...bubble, sequence: message.sequence })));
}

function historyBubble(message: ChatMessage): Bubble[] {
    if (message.type === 'user') return [{ kind: 'user', id: message.id, text: message.content }];
    if (message.type === 'assistant') return [{ kind: 'assistant', id: message.id, text: message.content, streaming: message.isStreaming }];
    if (message.type === 'reasoning') return [{ kind: 'reasoning', id: message.id, text: message.content, streaming: message.isStreaming }];
    if (message.type === 'session_event') return [{ kind: 'event', id: message.id, text: message.message ?? '', level: message.eventType === 'error' ? 'error' : 'info' }];
    if (message.type === 'tool_call') return [{
      kind: 'tool', id: toolRowId(message.toolCallId), toolCallId: message.toolCallId, toolName: message.toolName,
      args: message.args, result: message.result,
      status: message.completed ? message.success === false ? 'error' : 'done' : 'running',
    }];
    return [];
}

export type Bubble = (
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string; streaming: boolean }
  | { kind: 'reasoning'; id: string; text: string; streaming?: boolean }
  | { kind: 'tool'; id: string; toolCallId: string; toolName: string; args: Record<string, unknown>; status: 'running' | 'done' | 'error'; result?: string }
  | { kind: 'event'; id: string; level: 'info' | 'error'; text: string }
) & { sequence?: number };

let counter = 0;
function genId(): string {
  counter += 1;
  return `b${counter}-${Date.now()}`;
}

function toolRowId(toolCallId: string): string {
  return toolCallId ? `tool:${toolCallId}` : genId();
}

/** Fold a single live ChatEvent into the transcript, returning a new array. */
export function applyChatEvent(bubbles: Bubble[], event: ChatEvent): Bubble[] {
  if (event.type === 'assistant.reasoning' || event.type === 'assistant.reasoning_delta') {
    const last = bubbles[bubbles.length - 1];
    const id = event.reasoningId ? `reasoning:${event.reasoningId}`
      : last?.kind === 'reasoning' && last.streaming ? last.id : genId();
    const index = bubbles.findIndex(bubble => bubble.id === id);
    const previous = bubbles[index];
    const streaming = event.type === 'assistant.reasoning_delta';
    if (previous?.kind === 'reasoning' && previous.streaming === false && streaming) return bubbles;
    const text = streaming ? (previous?.kind === 'reasoning' ? previous.text : '') + event.delta : event.content;
    const next: Bubble = { id, kind: 'reasoning', text, streaming };
    return index < 0 ? [...bubbles, next] : bubbles.map((bubble, i) => i === index ? next : bubble);
  }
  if ((event.type === 'assistant.message' || event.type === 'assistant.message_delta') && event.messageId) {
    const id = `assistant:${event.messageId}`;
    const index = bubbles.findIndex(bubble => bubble.id === id);
    const previous = bubbles[index];
    const streaming = event.type === 'assistant.message_delta';
    if (previous?.kind === 'assistant' && !previous.streaming && streaming) return bubbles;
    const text = streaming ? (previous?.kind === 'assistant' ? previous.text : '') + event.delta : event.content;
    const next: Bubble = { id, kind: 'assistant', text, streaming };
    return index < 0 ? [...bubbles, next] : bubbles.map((bubble, i) => i === index ? next : bubble);
  }
  switch (event.type) {
    case 'user.message': {
      const id = event.messageId ? `user:${event.messageId}` : genId();
      return bubbles.some(bubble => bubble.id === id) ? bubbles : [...bubbles, { kind: 'user', id, text: event.content }];
    }
    case 'assistant.message_delta': {
      const last = bubbles[bubbles.length - 1];
      if (last && last.kind === 'assistant' && last.streaming) {
        const next = bubbles.slice();
        next[next.length - 1] = { ...last, text: last.text + event.delta };
        return next;
      }
      return [...bubbles, { kind: 'assistant', id: genId(), text: event.delta, streaming: true }];
    }
    case 'assistant.message': {
      const last = bubbles[bubbles.length - 1];
      if (last && last.kind === 'assistant' && last.streaming) {
        const next = bubbles.slice();
        next[next.length - 1] = { ...last, text: event.content || last.text, streaming: false };
        return next;
      }
      if (!event.content) return bubbles;
      return [...bubbles, { kind: 'assistant', id: genId(), text: event.content, streaming: false }];
    }
    case 'tool.start':
      if (event.toolCallId && bubbles.some(bubble => bubble.kind === 'tool' && bubble.toolCallId === event.toolCallId)) return bubbles;
      return [...bubbles, {
        kind: 'tool', id: toolRowId(event.toolCallId), toolCallId: event.toolCallId,
        toolName: event.toolName, args: event.args || {}, status: 'running',
      }];
    case 'tool.complete':
      return bubbles.map((b) =>
        b.kind === 'tool' && b.toolCallId === event.toolCallId
          ? { ...b, status: event.success ? 'done' : 'error', result: event.result }
          : b,
      );
    case 'session.error':
      return [...bubbles, { kind: 'event', id: genId(), level: 'error', text: event.message || 'Session error' }];
    case 'session.restarted':
      return [...bubbles, { kind: 'event', id: genId(), level: 'info', text: event.message || 'Session restarted with prior context.' }];
    default:
      return bubbles;
  }
}
