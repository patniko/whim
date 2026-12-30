import type {
  ApprovalMessage, ChatMessage, ElicitationMessage, SandboxBlockMessage, UserInputMessage,
} from '../../shared/chat-types';
import { orderTranscript } from '../../shared/chat-identity';

export const MAX_WINDOW_ROWS = 80;
export const ROW_GAP = 4;
/** What a row counts for until it has been drawn and measured. */
const ESTIMATED_ROW = 100;

/** Measured heights survive prepends; prefix sums support logarithmic viewport lookups. */
export class TranscriptLayout {
  readonly ids: string[];
  readonly positions = new Map<string, number>();
  private readonly tree: number[];
  private readonly heights: number[];

  constructor(messages: Array<{ id: string }>, measured: ReadonlyMap<string, number>) {
    this.ids = messages.map(message => message.id);
    this.heights = messages.map(message => measured.get(message.id) ?? ESTIMATED_ROW);
    this.tree = Array.from({ length: messages.length + 1 }, () => 0);
    this.ids.forEach((id, index) => {
      this.positions.set(id, index);
      const slot = index + 1;
      this.tree[slot] += this.heights[index];
      const parent = slot + (slot & -slot);
      if (parent < this.tree.length) this.tree[parent] += this.tree[slot];
    });
  }

  private add(index: number, delta: number) {
    for (let i = index + 1; i < this.tree.length; i += i & -i) this.tree[i] += delta;
  }

  offset(index: number): number {
    let sum = 0;
    for (let i = Math.min(index, this.ids.length); i > 0; i -= i & -i) sum += this.tree[i];
    return sum;
  }

  get total(): number { return this.offset(this.ids.length); }

  measure(id: string, height: number): boolean {
    const index = this.positions.get(id);
    if (index === undefined || !Number.isFinite(height) || height < ROW_GAP ||
      Math.abs(this.heights[index] - height) < 0.5) return false;
    this.add(index, height - this.heights[index]);
    this.heights[index] = height;
    return true;
  }

  indexAt(offset: number): number {
    let index = 0;
    let sum = 0;
    let bit = 1;
    while (bit * 2 <= this.ids.length) bit *= 2;
    for (; bit > 0; bit >>= 1) {
      const next = index + bit;
      if (next < this.tree.length && sum + this.tree[next] <= offset) {
        sum += this.tree[next];
        index = next;
      }
    }
    return Math.min(index, Math.max(0, this.ids.length - 1));
  }

  window(top: number, height: number): { start: number; end: number } {
    const first = this.indexAt(Math.max(0, top));
    const start = Math.max(0, first - 8);
    // The overscan budget must never truncate the viewport on very tall windows
    // or runs of unusually short rows.
    const end = Math.min(this.ids.length, Math.max(this.indexAt(top + height) + 1,
      Math.min(start + MAX_WINDOW_ROWS, this.indexAt(top + height + 400) + 9)));
    return { start, end };
  }
}

export type PromptMessage = (ApprovalMessage | UserInputMessage | ElicitationMessage | SandboxBlockMessage)
  & { sequence?: number };

/** A prompt the worker is still waiting on. */
export function hasPendingInteraction(message: ChatMessage): message is PromptMessage {
  return (message.type === 'approval' || message.type === 'user_input' ||
    message.type === 'elicitation' || message.type === 'sandbox_block') && !message.responded;
}

/** Marks a prompt as answered. With no outcome it just ended, for example because its worker did. */
export function settlePrompt(messages: ChatMessage[], requestId: string, outcome: object = {}): ChatMessage[] {
  return messages.map(message => 'requestId' in message && message.requestId === requestId
    ? { ...message, ...outcome, responded: true } : message);
}

/** Asks again, for when an answer never reached the worker. */
export function reopenPrompts(messages: ChatMessage[], requestIds: readonly string[]): ChatMessage[] {
  return messages.map(message => 'requestId' in message && requestIds.includes(message.requestId)
    ? { ...message, responded: false } : message);
}

/** Pages are already normalized by the history owner; no transport calls live here. */
export interface ChatHistoryPaging {
  hasOlder: boolean;
  loading: boolean;
  /** The last page didn't load. Nothing is retried until the reader asks. */
  failed: boolean;
  loadOlder: () => void;
}

export interface ChatHistorySource {
  hasOlder: boolean;
  /** Return normalized messages with stable IDs, oldest first. The provider owns its cursor. */
  loadOlder: () => Promise<ChatMessage[]>;
}

export function prependHistoryPage(current: ChatMessage[], older: ChatMessage[]): ChatMessage[] {
  // Live resolutions/content win over overlapping, older snapshot rows.
  const ids = new Set(current.map(message => message.id));
  const identities = new Set(current.map(messageIdentity));
  const positions = new Map(current.map((message, index) => [messageIdentity(message), index]));
  const retained = [...current];
  return orderTranscript([...older.filter(message => {
    const identity = messageIdentity(message);
    if (ids.has(message.id) || identities.has(identity)) {
      const index = positions.get(identity);
      const previous = index === undefined ? undefined : retained[index];
      if (previous && index !== undefined && (
        (hasPendingInteraction(previous) && !hasPendingInteraction(message))
        || (previous.type === 'tool_call' && !previous.completed && message.type === 'tool_call' && message.completed)
      )) retained[index] = { ...message, id: previous.id };
      return false;
    }
    ids.add(message.id);
    identities.add(identity);
    return true;
    // Every open prompt came with the first page, so one that only turns up here is over.
  }).map(message => hasPendingInteraction(message) ? { ...message, responded: true } : message), ...retained]);
}

export function messageIdentity(message: ChatMessage): string {
  if (message.type === 'tool_call') return `tool:${message.toolCallId}`;
  if (message.type === 'reasoning' && message.reasoningId) return `reasoning:${message.reasoningId}`;
  if ('requestId' in message) return `${message.type}:${message.requestId}`;
  return `id:${message.id}`;
}
