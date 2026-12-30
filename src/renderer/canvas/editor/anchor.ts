import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { Anchor, TextAnchor, CommentThread } from '../types';

// Object-replacement char stands in for non-text inline leaves (images, mentions)
// so flattened text offsets stay roughly aligned with ProseMirror positions.
const OBJ = '\uFFFC';
const CONTEXT_LEN = 32;
/** How much around a short quote has to be as it was. Words like " of the " are everywhere. */
const MIN_CONTEXT = 12;
/** What is needed on each side of text that was rewritten. */
const MIN_SIDE = 4;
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

/** Part of the flattened text. */
interface Slice {
  start: number;
  end: number;
}

/** The flattened text between two positions. */
function sliceOf(flat: FlatDoc, { from, to }: TextRange): Slice {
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

const overlaps = (slices: readonly Slice[] | undefined, start: number, end: number) =>
  !slices || slices.some(slice => slice.start < end && slice.end > start);

function findQuote(text: string, quote: string, anchor: TextAnchor, added?: readonly Slice[]): [number, number] | null {
  if (!quote) return null;
  let best = -1;
  let bestScore = -1;
  let start = text.indexOf(quote);
  for (let count = 0; start !== -1 && count < 200; count++) {
    const score = contextScore(text, start, start + quote.length, anchor);
    if (score > bestScore && overlaps(added, start, start + quote.length)) [best, bestScore] = [start, score];
    start = text.indexOf(quote, start + 1);
  }
  if (best < 0) return null;
  // Text that was cut and is pasted on its own has nothing around it to go by.
  const isPasted = quote.length > 1 && added?.some(({ start, end }) => text.slice(start, end).trim() === quote.trim());
  // The same few words somewhere else are not the text that was commented on.
  const context = Math.min(MIN_CONTEXT, (anchor.prefix ?? '').length + (anchor.suffix ?? '').length);
  return isPasted || bestScore >= context || quote.length >= DISTINCT_QUOTE ? [best, best + quote.length] : null;
}

/** Text that was rewritten is still between the same words. */
function findRewritten(text: string, quote: string, { prefix = '', suffix = '' }: TextAnchor): [number, number] | null {
  if (prefix.trim().length < MIN_SIDE || suffix.trim().length < MIN_SIDE) return null;
  const start = text.indexOf(prefix) + prefix.length;
  if (start < prefix.length || text.indexOf(prefix, start) >= 0) return null;
  const end = text.indexOf(suffix, start);
  if (end <= start || end - start > quote.length * 2 + 80) return null;
  // New paragraphs don't take the place of a few words.
  return quote.includes('\n') || !text.slice(start, end).includes('\n') ? [start, end] : null;
}

/**
 * Find the text a comment is about, or what was written in its place. Null when
 * both are gone. With `added`, only text that overlaps one of these ranges counts.
 */
export function resolveThreadRange(
  flat: FlatDoc, { quote, anchor }: Pick<CommentThread, 'quote' | 'anchor'>, added?: readonly TextRange[],
): (TextRange & { isRewritten: boolean }) | null {
  const slices = added?.map(range => sliceOf(flat, range));
  const same = findQuote(flat.text, quote, anchor, slices);
  const found = same ?? findRewritten(flat.text, quote, anchor);
  if (!found || !overlaps(slices, ...found)) return null;
  const from = flat.map[found[0]];
  const to = flat.map[found[1] - 1] + 1;
  return to > from ? { from, to, isRewritten: !same } : null;
}

/** A quote, and the text around it, to find a range again by. */
export function computeAnchor(flat: FlatDoc, range: TextRange): { quote: string; anchor: TextAnchor } {
  const { start, end } = sliceOf(flat, range);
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
