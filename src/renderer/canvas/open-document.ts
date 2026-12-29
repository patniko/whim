import { mergeCanvasDocuments, type MergeText } from '../../shared/canvas-document';
import type { CanvasSaveResult } from '../../shared/ipc-contract';
import { startTiming } from '../../shared/performance';
import { mergeInWorker } from './merge-client';

const AUTOSAVE_DELAY_MS = 2000;
/** Someone who types without a pause is saved this often. */
const AUTOSAVE_LIMIT_MS = 10_000;
const RETRY_DELAY_MS = 10_000;
const SAVED_MESSAGE_MS = 1500;
const COMPOSITION_POLL_MS = 100;
/** In a browser, the reply to a save can overtake older announcements by about this much. */
const ECHO_WAIT_MS = 250;
const ECHO_WINDOW_MS = 5000;
const SAVE_FAILED = 'Couldn’t save. Trying again soon…';

const delay = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/** What an open document needs from the editor that shows it. */
export interface DocumentEditor {
  /** The whole document as it is on screen. */
  read(): string;
  /** Put `content` on screen. This doesn't count as an edit. */
  show(content: string): void;
  /** An input method is composing text, which a change to the document would break off. */
  isComposing(): boolean;
  write(content: string, base: string): Promise<CanvasSaveResult>;
  onDirtyChange(dirty: boolean): void;
  onStatus(message: string, clearAfterMs?: number): void;
  /** Why the text can't be saved, for as long as that is so. Otherwise empty. */
  onProblem(reason: string): void;
}

/**
 * One open document and the file behind it.
 *
 * `base` is the file text this editor last read or wrote. It goes along with
 * every save, so the main process can merge in what others changed since then.
 * Nothing is written until the user edits something. Until then `content` is the
 * text of the file, not what the editor would make of it.
 *
 * Saves and outside changes run one at a time, so a change that arrives during a
 * save waits for its result.
 */
export class OpenDocument {
  private base: string;
  private edited = false;
  /** Counts edits, to notice the ones made while something else runs. */
  private revision = 0;
  private incoming: string | null = null;
  private savedAt = -Infinity;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** When the edits that aren't saved yet have waited long enough. */
  private saveBy: number | undefined;
  private readonly closed = new AbortController();
  private readonly mergeText: MergeText = async (base, ours, theirs) =>
    (await mergeInWorker(base, ours, theirs, this.closed.signal)).merged;

  constructor(content: string, private readonly editor: DocumentEditor) {
    this.base = content;
  }

  get content(): string {
    return this.edited ? this.editor.read() : this.base;
  }

  /** The user changed something. */
  edit(): void {
    this.revision++;
    const isFirst = !this.edited;
    this.edited = true;
    this.saveSoon();
    if (isFirst) this.report('Saving…');
  }

  save(): Promise<CanvasSaveResult> {
    return this.enqueue(() => this.write());
  }

  /** Save until nothing is left, including what is typed while saving. */
  async finish(): Promise<CanvasSaveResult> {
    let result: CanvasSaveResult;
    do result = await this.save(); while (result.success && this.edited);
    return result;
  }

  /** Somebody else wrote `content` to the file. */
  receive(content: string): void {
    this.incoming = content;
    void this.enqueue(async () => {
      // Right after a save, this can be from before it. Then the save's own is next.
      if (Date.now() - this.savedAt < ECHO_WINDOW_MS) await delay(ECHO_WAIT_MS);
      await this.composed();
      // Of several changes that waited, only the last one is still current.
      const latest = this.incoming;
      this.incoming = null;
      if (latest === null || latest === this.base || this.closed.signal.aborted) return;
      // The file can have moved on again by now, so unsaved edits aren't merged with
      // this text. Saving them merges with what is really in the file.
      const { base } = this;
      if (this.edited) await this.write();
      if (!this.edited && this.base === base) await this.adopt(latest);
    });
  }

  close(): void {
    clearTimeout(this.timer);
    this.closed.abort();
  }

  /** One task that fails must not hold up the ones after it. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(error => console.error('[canvas] Could not save or show a change:', error));
    return result;
  }

  /** Tell the host, whose errors must not keep anything from being saved. */
  private report(message: string, clearAfterMs?: number, problem = ''): void {
    try {
      this.editor.onProblem(problem);
      this.editor.onDirtyChange(this.edited);
      this.editor.onStatus(message, clearAfterMs);
    } catch (error) {
      console.error('[canvas] Could not show whether everything is saved:', error);
    }
  }

  private async composed(): Promise<void> {
    while (this.editor.isComposing() && !this.closed.signal.aborted) await delay(COMPOSITION_POLL_MS);
  }

  /** Save at the next pause, or after a while when there is none. */
  private saveSoon(): void {
    const now = Date.now();
    this.saveBy ??= now + AUTOSAVE_LIMIT_MS;
    this.saveIn(Math.min(AUTOSAVE_DELAY_MS, this.saveBy - now));
  }

  private saveIn(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.saveBy = undefined;
      void this.save();
    }, ms);
  }

  private async write(): Promise<CanvasSaveResult> {
    clearTimeout(this.timer);
    this.saveBy = undefined;
    if (!this.edited || this.closed.signal.aborted) return { success: true };
    const { revision } = this;
    let sent = this.base;
    let result: CanvasSaveResult = { success: true };
    const end = startTiming('save.document');
    try {
      sent = this.content;
      if (sent !== this.base) result = await this.editor.write(sent, this.base);
    } catch (error) {
      console.error('[canvas] Could not save:', error);
      result = { success: false };
    }
    end(result.success);
    if (this.closed.signal.aborted) return result;
    if (!result.success) {
      this.saveIn(RETRY_DELAY_MS);
      this.report(SAVE_FAILED, undefined, result.error);
      return { success: false, error: result.error ?? SAVE_FAILED };
    }
    this.savedAt = Date.now();
    // Edits made since then build on the text that was sent.
    this.base = sent;
    if (revision === this.revision) this.edited = false;
    if (result.content !== undefined && result.content !== sent) {
      await this.composed();
      await this.adopt(result.content);
    }
    if (this.closed.signal.aborted) return result;
    if (this.edited) {
      this.saveSoon();
      this.report('Saving…');
    } else this.report('Saved ✓', SAVED_MESSAGE_MS);
    return { success: true };
  }

  /**
   * Show text that is in the file, together with edits that aren't saved yet.
   *
   * When that can't be done, `base` stays as it is. It still fits the text on
   * screen, so the main process merges both when that is saved.
   */
  private async adopt(stored: string): Promise<void> {
    const { revision } = this;
    try {
      const next = this.edited
        ? await mergeCanvasDocuments(this.base, this.content, stored, this.mergeText)
        : stored;
      if (this.closed.signal.aborted || revision !== this.revision) return;
      this.editor.show(next);
      this.base = stored;
      this.edited = next !== stored;
    } catch (error) {
      console.warn('[canvas] Could not show an outside change yet:', error);
    }
  }
}
