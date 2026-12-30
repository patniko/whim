import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent, ChatMessage } from '../../shared/chat-types';
import { OpenChat } from './open-chat';

vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));
vi.stubGlobal('cancelAnimationFrame', clearTimeout);

/** Stored messages `from`..`to`, one per sequence number. */
const stored = (from: number, to: number): ChatMessage[] => Array.from({ length: to - from + 1 }, (_, index) => ({
  id: `assistant:m${from + index}`, type: 'assistant', content: `message ${from + index}`, isStreaming: false, timestamp: '', sequence: from + index,
}));
const page = (from: number, to: number) => ({
  items: stored(from, to), total: to, watermark: to, nextCursor: from > 1 ? `before-${from}` : null,
});
const live = (sequence: number): ChatEvent => ({
  type: 'assistant.message', messageId: `m${sequence}`, content: `message ${sequence}`, sequence,
});

function open() {
  const invoke = vi.fn();
  const chat = new OpenChat({ invoke } as never, 'agent-1', () => {});
  return { invoke, chat, texts: () => chat.rows.map((row) => ('text' in row ? row.text : row.kind)) };
}
const messages = (from: number, to: number) => stored(from, to).map((message) => (message as { content: string }).content);

describe('OpenChat', () => {
  it('shows live events after the history they belong to, once', async () => {
    const { invoke, chat, texts } = open();
    let answer!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const loading = chat.load();
    chat.receive(live(3));
    chat.receive(live(4));
    answer(page(1, 3));
    await loading;
    // Events can also be slower than the answer that includes them.
    chat.receive(live(2));
    expect(texts()).toEqual(messages(1, 4));
  });

  it('loads older messages page by page, and offers another try when that fails', async () => {
    const { invoke, chat, texts } = open();
    invoke.mockResolvedValueOnce(page(7, 9)).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page(4, 6)).mockResolvedValueOnce(page(1, 3));
    await chat.load();
    await chat.loadOlder();
    expect([chat.older, texts()]).toEqual(['failed', messages(7, 9)]);
    await chat.loadOlder();
    await chat.loadOlder();
    expect(invoke).toHaveBeenLastCalledWith('agent:history-page', 'agent-1', { cursor: 'before-4' });
    expect([chat.older, texts()]).toEqual(['none', messages(1, 9)]);
  });

  it('catches up after missed events without losing the older messages it shows', async () => {
    const { invoke, chat, texts } = open();
    invoke.mockResolvedValueOnce(page(4, 6)).mockResolvedValueOnce(page(1, 3)).mockResolvedValueOnce(page(6, 8));
    await chat.load();
    await chat.loadOlder();
    chat.receive({ type: 'assistant.message_delta', messageId: 'm7', delta: 'mess' });
    await chat.load();
    expect(texts()).toEqual(messages(1, 8));

    // So much was missed that messages in between would be skipped silently.
    invoke.mockResolvedValueOnce(page(20, 22));
    await chat.load();
    expect([chat.older, texts()]).toEqual(['more', messages(20, 22)]);
  });

  it('takes a message out again when it could not be sent', async () => {
    const { invoke, chat, texts } = open();
    invoke.mockResolvedValueOnce(page(1, 1));
    await chat.load();
    invoke.mockResolvedValueOnce({ error: 'Worker is busy.' });
    await expect(chat.send('Hello')).rejects.toThrow('Worker is busy.');
    expect(texts()).toEqual(messages(1, 1));

    invoke.mockResolvedValueOnce({ messageId: 'u1' });
    await chat.send('Hello');
    expect(chat.rows.at(-1)).toMatchObject({ id: 'user:u1', text: 'Hello' });
  });

  it('keeps a message that is still being sent while history loads', async () => {
    const { invoke, chat, texts } = open();
    let sent!: (value: unknown) => void;
    invoke.mockResolvedValueOnce(page(1, 1));
    await chat.load();
    invoke.mockReturnValueOnce(new Promise((resolve) => { sent = resolve; })).mockResolvedValueOnce(page(1, 1));
    const sending = chat.send('Hello');
    await chat.load();
    expect(texts()).toEqual(['message 1', 'Hello']);
    sent({ messageId: 'u1' });
    await sending;
  });

  it('shows what it sent once, and what was sent from elsewhere as well', async () => {
    const { invoke, chat } = open();
    invoke.mockResolvedValueOnce(page(1, 1));
    await chat.load();
    let sent!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise((resolve) => { sent = resolve; }));
    const sending = chat.send('Hello');
    // The worker can report the message before the call that sent it returns.
    chat.receive({ type: 'user.message', messageId: 'u1', content: 'Hello', sequence: 2 });
    chat.receive({ type: 'user.message', messageId: 'u2', content: 'From the desktop', sequence: 3 });
    sent({ messageId: 'u1' });
    await sending;
    expect(chat.rows.slice(1)).toMatchObject([{ id: 'user:u1', text: 'Hello' }, { id: 'user:u2', text: 'From the desktop' }]);
  });

  it('loads again when a turn ends, for messages sent from the desktop', async () => {
    const { invoke, chat, texts } = open();
    invoke.mockResolvedValueOnce(page(1, 1)).mockResolvedValueOnce(page(1, 3));
    await chat.load();
    chat.receive(live(3));
    chat.receive({ type: 'session.idle' });
    await vi.waitFor(() => expect(texts()).toEqual(messages(1, 3)));
  });
});
