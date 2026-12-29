import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { Anchor, TextAnchor, CommentThread } from '../types';

// Object-replacement char stands in for non-text inline leaves (images, mentions)
// so flattened text offsets stay roughly aligned with ProseMirror positions.
const OBJ = '\uFFFC';
const CONTEXT_LEN = 32;
/** Less than this around a quote says nothing about where it belongs. */
const MIN_CONTEXT = 4;
/** A quote this long is unlikely to appear twice by chance. */
const DISTINCT_QUOTE = 16;

export interface FlatDoc {
  text: string;
  /** map[i] = ProseMirror position of flattened-text char i. */
  map: number[];
}

export interface TextRange {
  from: number;
  to: number;
}

/** Flatten a document to plain text, one line per text block, with the position of every character. */
export function flattenDoc(doc: ProseNode): FlatDoc {
  let text = '';
  const map: number[] = [];

  doc.descendants((node, pos) => {
    if (node.isText) {
      const t = node.text ?? '';
      for (let i = 0; i < t.length; i++) {
        text += t[i];
        map.push(pos + i);
      }
      return false;
    }
    if (node.isTextblock) {
      if (text.length > 0) {
        text += '\n';
        map.push(pos);
      }
      return true;
    }
    if (node.isInline && node.isLeaf) {
      text += OBJ;
      map.push(pos);
      return false;
    }
    return true;
  });

  return { text, map };
}

/** The flattened text between two positions. */
function sliceOf(flat: FlatDoc, from: number, to: number): { start: number; end: number } {
  const offsetOf = (pos: number) => {
    const index = flat.map.findIndex(at => at >= pos);
    return index < 0 ? flat.map.length : index;
  };
  return { start: offsetOf(from), end: offsetOf(to) };
}

/** How many characters next to a quote are the ones that were there when it was written. */
function contextScore(text: string, start: number, end: number, { prefix = '', suffix = '' }: TextAnchor): number {
  let before = 0;
  while (before < prefix.length && text[start - 1 - before] === prefix[prefix.length - 1 - before]) before++;
  let after = 0;
  while (after < suffix.length && text[end + after] === suffix[after]) after++;
  return before + after;
}

function findQuote(text: string, quote: string, anchor: TextAnchor): [number, number] | null {
  if (!quote) return null;
  let best = -1;
  let bestScore = -1;
  let start = text.indexOf(quote);
  for (let count = 0; start !== -1 && count < 200; count++) {
    const score = contextScore(text, start, start + quote.length, anchor);
    if (score > bestScore) [best, bestScore] = [start, score];
    start = text.indexOf(quote, start + 1);
  }
  if (best < 0) return null;
  // The same few words somewhere else are not the text that was commented on.
  const context = Math.min(MIN_CONTEXT, (anchor.prefix ?? '').length + (anchor.suffix ?? '').length);
  return bestScore >= context || quote.length >= DISTINCT_QUOTE ? [best, best + quote.length] : null;
}

/** Text that was rewritten while the canvas was closed is still between the same words. */
function findRewritten(text: string, quote: string, { prefix = '', suffix = '' }: TextAnchor): [number, number] | null {
  if (prefix.trim().length < MIN_CONTEXT || suffix.trim().length < MIN_CONTEXT) return null;
  const start = text.indexOf(prefix) + prefix.length;
  if (start < prefix.length || text.indexOf(prefix, start) >= 0) return null;
  const end = text.indexOf(suffix, start);
  return end > start && end - start <= quote.length * 2 + 80 ? [start, end] : null;
}

/** Find the text a comment is about, or null when it is gone. */
export function resolveThreadRange(flat: FlatDoc, thread: Pick<CommentThread, 'quote' | 'anchor'>): TextRange | null {
  const found = findQuote(flat.text, thread.quote, thread.anchor) ?? findRewritten(flat.text, thread.quote, thread.anchor);
  if (!found) return null;
  const from = flat.map[found[0]];
  const to = flat.map[found[1] - 1] + 1;
  return to > from ? { from, to } : null;
}

/** A quote, and the text around it, to find a range again by. */
export function computeAnchor(flat: FlatDoc, { from, to }: TextRange): { quote: string; anchor: TextAnchor } {
  const { start, end } = sliceOf(flat, from, to);
  return {
    quote: flat.text.slice(start, end),
    anchor: {
      kind: 'text',
      prefix: flat.text.slice(Math.max(0, start - CONTEXT_LEN), start),
      suffix: flat.text.slice(end, end + CONTEXT_LEN),
    },
  };
}

/** Find the place in the text an agent works at, or null. */
export function resolveCaretAnchor(doc: ProseNode, anchor: Anchor | undefined): number | null {
  if (!anchor || 'threadId' in anchor) return null;
  const { text, map } = flattenDoc(doc);
  const { prefix, suffix } = anchor;
  const start = prefix ? findQuote(text, prefix, { suffix })?.[0] ?? text.lastIndexOf(prefix) : -1;
  if (prefix && start >= 0) return map[start + prefix.length - 1] + 1;
  const next = suffix ? text.indexOf(suffix) : -1;
  return next < 0 ? null : map[next];
}
