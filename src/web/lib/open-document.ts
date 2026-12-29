import { mergeInWorker } from '../../renderer/canvas/merge-client';
import { joinCanvasDocument, mergeCanvasDocuments, splitCanvasDocument } from '../../shared/canvas-document';
import type { WebRemoteClient } from './client';

/** whim answered that it could not read or store the document. */
export class DocumentError extends Error {}

type Client = Pick<WebRemoteClient, 'invoke' | 'invokeAt'>;

/**
 * A canvas opened on the phone.
 *
 * Only the Markdown is edited as text. Properties and comments stay with the
 * document and are put back as they were. `base` is the stored text this page
 * last saw. It goes along with every save, which is what lets whim combine
 * edits made in several places instead of keeping only the last one.
 */
export class OpenDocument {
  private base: string;
  private text: string;
  /** What the text box shows, which may end in blank lines that aren't stored. */
  body: string;
  /** Number of the last event that `base` includes. */
  private seq: number;
  /** Stored text that arrived but hasn't been taken over yet. Only the newest matters. */
  private incoming: { stored: string; seq: number } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private released = false;

  static async open(client: Client, id: string, onChange: () => void): Promise<OpenDocument> {
    const { stored, seq } = await read(client, id);
    return new OpenDocument(client, id, onChange, stored, seq);
  }

  private constructor(
    private readonly client: Client,
    readonly id: string,
    private readonly onChange: () => void,
    stored: string,
    seq: number,
  ) {
    this.base = stored;
    this.text = stored;
    this.body = splitCanvasDocument(stored).body;
    this.seq = seq;
  }

  get unsaved(): boolean {
    return !this.released && this.text !== this.base;
  }

  edit(body: string): void {
    // Joining the parts again may format them differently, so going back to the
    // stored text means exactly that text.
    this.text = body === splitCanvasDocument(this.base).body
      ? this.base
      : joinCanvasDocument({ ...splitCanvasDocument(this.text), body });
    this.body = body;
    this.onChange();
  }

  /** Take over text that whim announced as stored. Waits for a save that is under way. */
  receive(stored: string, seq: number): Promise<void> {
    this.incoming = { stored, seq };
    return this.inTurn(async () => {
      const latest = this.incoming;
      this.incoming = null;
      // Announced before whim's last answer, so already part of it. Our own
      // saves come back like this, and may arrive after a later one is done.
      if (!latest || latest.seq <= this.seq) return;
      this.seq = latest.seq;
      await this.adopt(latest.stored);
    });
  }

  /** Catch up after updates were missed. */
  refresh(): Promise<void> {
    return this.inTurn(async () => {
      const { stored, seq } = await read(this.client, this.id);
      this.seq = seq;
      await this.adopt(stored);
    });
  }

  /** Store everything typed so far. When that fails, the text stays here, unsaved. */
  save(): Promise<void> {
    return this.inTurn(async () => {
      while (this.unsaved) {
        const sent = this.text;
        const { result, seq } = await this.client.invokeAt('canvas:write', this.id, sent, this.base);
        if (!result.success) throw new DocumentError(result.error);
        this.base = sent;
        this.seq = seq;
        await this.adopt(result.content ?? sent);
      }
    });
  }

  /** Let go of the document. Anything that isn't stored is dropped, also when a save is under way. */
  release(): void {
    this.released = true;
    this.client.invoke('canvas:close', this.id, null).catch(() => { /* nothing depends on it */ });
  }

  private async adopt(stored: string): Promise<void> {
    if (stored === this.base) return;
    let text = stored;
    while (this.unsaved) {
      const mine = this.text;
      text = await mergeCanvasDocuments(this.base, mine, stored,
        async (base, ours, theirs) => (await mergeInWorker(base, ours, theirs)).merged);
      // Merge again when more was typed in the meantime.
      if (mine === this.text) break;
    }
    this.base = stored;
    this.text = text;
    this.body = splitCanvasDocument(text).body;
    this.onChange();
  }

  /** Saves and updates run one after the other, so neither works with half of the other. */
  private inTurn(run: () => Promise<void>): Promise<void> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => { /* reported to whoever asked */ });
    return result;
  }
}

async function read(client: Client, id: string): Promise<{ stored: string; seq: number }> {
  const { result, seq } = await client.invokeAt('canvas:read', id);
  if (result.error) throw new DocumentError(result.error);
  return { stored: result.content, seq };
}
