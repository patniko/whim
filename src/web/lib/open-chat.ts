import { createEventBatch } from '../../renderer/chat/event-batch';
import { acknowledgeUserMessage } from '../../shared/chat-identity';
import type { ChatEvent } from '../../shared/chat-types';
import type { ChatHistoryPage } from '../../shared/paging';
import type { WebRemoteClient } from './client';
import { coalesce } from './coalesce';
import { applyChatEvent, historyBubbles, type Bubble } from './transcript';

/** whim answered that it did not take the message. */
export class SendError extends Error {}

/**
 * A worker's conversation opened on the phone: stored history, live events on
 * top of it, and messages that are being sent.
 */
export class OpenChat {
  rows: Bubble[] = [];
  state: 'loading' | 'ready' | 'failed' = 'loading';
  older: 'none' | 'more' | 'loading' | 'failed' = 'none';
  private olderCursor: string | null = null;
  /** Last stored event that `rows` includes. */
  private watermark = 0;
  /** Live events wait here while history loads, so they end up after it. */
  private waiting: ChatEvent[] | null = null;
  /** Rows of messages that whim hasn't confirmed yet. */
  private readonly sending = new Set<string>();
  private closed = false;
  private readonly batch = createEventBatch((event) => {
    if (this.waiting) this.waiting.push(event);
    else this.apply(event);
    this.changed();
  });

  constructor(
    private readonly client: Pick<WebRemoteClient, 'invoke'>,
    private readonly agentId: string,
    private readonly onChange: () => void,
  ) {}

  /** Load the latest messages. Doing it again catches up, and keeps older messages that were loaded. */
  readonly load = coalesce(async () => {
    if (this.closed) return;
    if (this.state === 'failed') {
      this.state = 'loading';
      this.changed();
    }
    const waiting: ChatEvent[] = [];
    this.waiting = waiting;
    try {
      this.showLatest(await this.client.invoke('agent:history-page', this.agentId));
    } catch (error) {
      console.warn('[web] Conversation could not be loaded:', error);
      if (this.state === 'loading') this.state = 'failed';
    } finally {
      this.waiting = null;
      waiting.forEach((event) => this.apply(event));
      this.changed();
    }
  });

  private showLatest(page: ChatHistoryPage): void {
    const latest = historyBubbles(page.items);
    const first = latest.find((row) => row.sequence !== undefined)?.sequence ?? Infinity;
    // Older rows only stay when nothing is missing between them and this page.
    let kept = 0;
    if (this.rows.some((row) => row.sequence !== undefined && row.sequence >= first)) {
      this.rows.forEach((row, index) => { if ((row.sequence ?? Infinity) < first) kept = index + 1; });
    }
    if (kept === 0) {
      this.olderCursor = page.nextCursor;
      this.older = page.nextCursor ? 'more' : 'none';
    }
    const sending = this.rows.filter((row) => this.sending.has(row.id));
    this.rows = [...this.rows.slice(0, kept), ...latest, ...sending];
    this.watermark = page.watermark;
    this.state = 'ready';
  }

  async loadOlder(): Promise<void> {
    const cursor = this.olderCursor;
    if (!cursor || this.older === 'loading') return;
    this.older = 'loading';
    this.changed();
    try {
      const page = await this.client.invoke('agent:history-page', this.agentId, { cursor });
      // Catching up may have started over with a newer page.
      if (cursor !== this.olderCursor) return;
      const known = new Set(this.rows.map((row) => row.id));
      this.rows = [...historyBubbles(page.items).filter((row) => !known.has(row.id)), ...this.rows];
      this.olderCursor = page.nextCursor;
      this.older = page.nextCursor ? 'more' : 'none';
    } catch (error) {
      console.warn('[web] Older messages could not be loaded:', error);
      this.older = 'failed';
    }
    this.changed();
  }

  receive(event: ChatEvent): void {
    this.batch.push(event);
    // The turn is stored now, including what was sent from other places.
    if (event.type === 'session.idle') void this.load();
  }

  /** Send a message. When that fails, the message is taken out again. */
  async send(text: string): Promise<void> {
    const id = crypto.randomUUID();
    this.sending.add(id);
    this.rows = [...this.rows, { kind: 'user', id, text }];
    this.changed();
    try {
      const result = await this.client.invoke('chat:send-message', this.agentId, text);
      if (result.error) throw new SendError(result.error);
      if (result.messageId) this.rows = acknowledgeUserMessage(this.rows, id, result.messageId);
    } catch (error) {
      this.rows = this.rows.filter((row) => row.id !== id);
      throw error;
    } finally {
      this.sending.delete(id);
      this.changed();
    }
  }

  close(): void {
    this.closed = true;
    this.batch.dispose();
  }

  private apply(event: ChatEvent): void {
    // Delivered late, after history that already has it.
    if (event.sequence !== undefined && event.sequence <= this.watermark) return;
    if (event.type === 'user.message' && event.messageId) {
      // This may be the message that is being sent, whose id only comes with whim's answer.
      const mine = this.rows.find((row) => this.sending.has(row.id) && row.kind === 'user' && row.text === event.content);
      if (mine) this.rows = acknowledgeUserMessage(this.rows, mine.id, event.messageId);
    }
    const before = new Set(this.rows);
    this.rows = applyChatEvent(this.rows, event)
      .map((row) => (before.has(row) || event.sequence === undefined ? row : { ...row, sequence: row.sequence ?? event.sequence }));
  }

  private changed(): void {
    if (!this.closed) this.onChange();
  }
}
