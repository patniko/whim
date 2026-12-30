import { describe, expect, it } from 'vitest';
import type { ChatEvent, ChatMessage } from '../../shared/chat-types';
import { applyChatEvent, historyBubbles, type Bubble } from './transcript';

const apply = (rows: Bubble[], events: ChatEvent[]) => events.reduce(applyChatEvent, rows);

describe('historyBubbles', () => {
  it('shows incomplete-history recovery notices without assigning them a durable sequence', () => {
    const message = 'Showing saved history, which may be incomplete. Reopen this conversation to retry recovering older runtime history.';
    const [bubble] = historyBubbles([{
      id: 'history-recovery:legacy', type: 'session_event', eventType: 'info',
      message, timestamp: '2026-09-10T12:00:00Z',
    }]);
    expect(bubble).toMatchObject({
      id: 'history-recovery:legacy', kind: 'event', level: 'info', text: message,
    });
    expect(bubble.sequence).toBeUndefined();
  });

  it('marks tools as running, done or failed', () => {
    const tool = (over: object) => ({ id: 'x', type: 'tool_call', toolCallId: 't', toolName: 'bash', args: {}, completed: true, timestamp: '', ...over }) as ChatMessage;
    expect(historyBubbles([tool({ completed: false }), tool({}), tool({ success: false })]))
      .toMatchObject([{ status: 'running' }, { status: 'done' }, { status: 'error' }]);
  });
});

describe('applyChatEvent', () => {
  // Loading history again would otherwise show everything twice.
  it('gives a row the same id whether it comes from history or a live event', () => {
    const timestamp = '';
    const history = historyBubbles([
      { id: 'assistant:a', type: 'assistant', content: 'Answer', isStreaming: false, timestamp },
      { id: 'reasoning:r', type: 'reasoning', reasoningId: 'r', content: 'Reasoning', isStreaming: false, timestamp },
      { id: 'history:1', type: 'tool_call', toolCallId: 't', toolName: 'view', args: {}, completed: false, timestamp },
    ]);
    const events: ChatEvent[] = [
      { type: 'assistant.message_delta', messageId: 'a', delta: 'Answer' },
      { type: 'assistant.reasoning_delta', reasoningId: 'r', delta: 'Reasoning' },
      { type: 'tool.start', toolCallId: 't', toolName: 'view', args: {} },
    ];
    expect(apply(history, events)).toEqual(history);
    expect(apply([], events).map((row) => row.id)).toEqual(history.map((row) => row.id));
  });

  it('accumulates streaming assistant deltas then finalizes', () => {
    let bubbles: Bubble[] = [];
    bubbles = applyChatEvent(bubbles, { type: 'assistant.message_delta', delta: 'Hel' });
    bubbles = applyChatEvent(bubbles, { type: 'assistant.message_delta', delta: 'lo' });
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toMatchObject({ kind: 'assistant', text: 'Hello', streaming: true });

    bubbles = applyChatEvent(bubbles, { type: 'assistant.message', content: 'Hello world' });
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toMatchObject({ kind: 'assistant', text: 'Hello world', streaming: false });
  });

  it('adds and completes a tool bubble', () => {
    const [tool] = apply([], [
      { type: 'tool.start', toolCallId: 'x', toolName: 'edit', args: { path: '/a.ts' } },
      { type: 'tool.complete', toolCallId: 'x', result: 'r', success: true },
    ]);
    expect(tool).toMatchObject({ kind: 'tool', status: 'done', result: 'r' });
  });

  it('appends an error event for session errors', () => {
    const bubbles = applyChatEvent([], { type: 'session.error', message: 'nope' });
    expect(bubbles[0]).toMatchObject({ kind: 'event', level: 'error', text: 'nope' });
  });
});
