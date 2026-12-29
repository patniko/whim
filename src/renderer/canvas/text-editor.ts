export interface InsertOptions {
  /** From `hold`. Without it, the text goes where the caret is. */
  place?: number;
  /** Keep it apart from the text around it instead of joining the line. */
  block?: boolean;
  /** What the place is waiting for next. */
  label?: string;
}

/** What the canvas does with either of its editors, rendered or raw. */
export interface TextEditorHandle {
  getMarkdown(): string;
  /** Show Markdown that came from outside, without counting it as an edit. */
  setMarkdown(markdown: string): void;
  isComposing(): boolean;
  getSelectedText(): string;
  /**
   * Keep hold of the selection, or of a point on screen, while the text around it
   * changes. Until the user puts the caret somewhere, that is the end of the text.
   * A label is shown there until the place is released.
   */
  hold(label?: string, point?: { x: number; y: number }): number;
  release(place: number): void;
  /** Insert Markdown. A held place moves along to the end of what was inserted. */
  insert(markdown: string, options?: InsertOptions): void;
  /** Link the selected text, or insert a link where the caret is. */
  insertLink(label: string, address: string): void;
  focus(): void;
}

let lastPlace = 0;

/** Places are numbered across editors, so one from the other mode is never mistaken for a local one. */
export function nextPlace(): number {
  return ++lastPlace;
}

/** The `(address)` part of a Markdown link, for an address that may hold any character. */
export function linkTarget(address: string): string {
  const plain = /^[^\s()<>\\]+$/.test(address);
  return plain ? `(${address})` : `(<${address.replace(/[<>\\]/g, '\\$&').replace(/[\r\n]+/g, ' ')}>)`;
}

export function markdownLink(label: string, address: string): string {
  return `[${escapeMarkdown(label.replace(/[\r\n]+/g, ' '))}]${linkTarget(address)}`;
}

/** Undo percent-encoding, where an address has any. */
export function decodeAddress(address: string): string {
  try {
    return decodeURIComponent(address);
  } catch {
    return address;
  }
}

/** Keep text from being read as Markdown. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*[\]<&~|]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\$&');
}
