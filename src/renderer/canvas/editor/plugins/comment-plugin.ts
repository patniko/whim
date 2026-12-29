import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import type { EditorState, Transaction } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { CanvasThreadAgentStatus, CommentThread } from '../../types';
import { computeAnchor, flattenDoc, resolveThreadRange, type FlatDoc, type TextRange } from '../anchor';
import { safePluginApply } from './plugin-utils';

interface CommentRange extends TextRange {
  /** The text was just replaced or taken out, so what is typed at its end belongs to it too. */
  open?: boolean;
}

interface CommentState {
  threads: readonly CommentThread[];
  statuses: readonly CanvasThreadAgentStatus[];
  activeId: string | null;
  /** Where the text of each thread is now. Null or empty once it was taken out. */
  ranges: ReadonlyMap<string, CommentRange | null>;
  set: DecorationSet;
}

export type CommentUpdate = Partial<Pick<CommentState, 'threads' | 'statuses' | 'activeId'>>;

export const commentPluginKey = new PluginKey<CommentState>('whim-comments');

/** Move a range along with an edit, or return null when its text went away together with more. */
function follow({ from, to, open }: CommentRange, tr: Transaction): CommentRange | null {
  for (const map of tr.mapping.maps) {
    let isGone = false;
    map.forEach((start, end) => {
      if (start === end || start > from || end < to) return;
      if (start === from && end === to) open = true;
      else isGone = true;
    });
    [from, to] = [map.map(from, from === to ? -1 : 1), map.map(to, open ? 1 : -1)];
    if (isGone || (from >= to && !open)) return null;
  }
  // Text in the next paragraph is not what takes its place.
  return { from, to: open ? Math.min(to, tr.doc.resolve(from).end()) : to, open };
}

/** Where in the new document a transaction put something. */
function addedRanges({ mapping }: Transaction): TextRange[] {
  const ranges: TextRange[] = [];
  mapping.maps.forEach((map, index) => map.forEach((_start, _end, from, to) => {
    const rest = mapping.slice(index + 1);
    ranges.push({ from: rest.map(from, -1), to: rest.map(to, 1) });
  }));
  return ranges;
}

function locate(doc: ProseNode, threads: readonly CommentThread[], before: CommentState, tr: Transaction) {
  const ranges = new Map<string, CommentRange | null>();
  let flat: FlatDoc | undefined;
  for (const thread of threads) {
    const known = before.ranges.get(thread.id);
    let range = known ? follow(known, tr) : null;
    if (!range || range.from === range.to) {
      // Text that was taken out comes back when that is undone, or when it is pasted
      // or rewritten. The same words that were elsewhere all along are not it.
      const isTakenOut = known !== undefined && before.threads.some(({ id, quote }) => id === thread.id && quote === thread.quote);
      const found = resolveThreadRange(flat ??= flattenDoc(doc), thread, isTakenOut ? addedRanges(tr) : undefined);
      if (found) range = { from: found.from, to: found.to, open: found.isRewritten };
    }
    ranges.set(thread.id, range);
  }
  return ranges;
}

function buildSet(doc: ProseNode, { threads, statuses, activeId, ranges }: Omit<CommentState, 'set'>): DecorationSet {
  const statusByThread = new Map(statuses.map(({ threadId, status }) => [threadId, status]));
  return DecorationSet.create(doc, threads.flatMap(({ id, resolvedAt }) => {
    const range = ranges.get(id);
    if (!range || range.from === range.to) return [];
    const classes = ['whim-comment'];
    if (resolvedAt) classes.push('whim-comment-resolved');
    if (id === activeId) classes.push('whim-comment-active');
    const status = statusByThread.get(id);
    if (status) classes.push('whim-comment-agent', `whim-comment-agent-${status}`);
    return Decoration.inline(range.from, range.to, { class: classes.join(' '), 'data-thread-id': id });
  }));
}

/** Highlights the text of comment threads and keeps track of it while it is edited. */
export const commentPlugin = new Plugin<CommentState>({
  key: commentPluginKey,
  state: {
    init: () => ({ threads: [], statuses: [], activeId: null, ranges: new Map(), set: DecorationSet.empty }),
    apply(tr, value, { selection }, { doc }): CommentState {
      return safePluginApply('comments', value, () => {
        const update = tr.getMeta(commentPluginKey) as CommentUpdate | undefined;
        if (!update && !tr.docChanged) {
          if (tr.selection.eq(selection) || ![...value.ranges.values()].some(range => range?.open)) return value;
          // Once the caret moves, typing next to the text is no longer replacing it.
          return { ...value, ranges: new Map([...value.ranges].map(([id, range]) => [id, range && { ...range, open: false }])) };
        }
        const next = { ...value, ...update };
        if (tr.docChanged || update?.threads) next.ranges = locate(doc, next.threads, value, tr);
        return { ...next, set: buildSet(doc, next) };
      });
    },
  },
  props: {
    decorations: state => commentPluginKey.getState(state)?.set,
  },
});

/** Where the text of a thread is, or null when it is gone. */
export function commentRange(state: EditorState, threadId: string): TextRange | null {
  const range = commentPluginKey.getState(state)?.ranges.get(threadId);
  return range && range.from < range.to ? range : null;
}

/** The thread on the text at `pos`. Of several, the one on the shortest text. */
export function commentAt(state: EditorState, pos: number): string | null {
  const hits = (commentPluginKey.getState(state)?.threads ?? []).flatMap(({ id }) => {
    const range = commentRange(state, id);
    return range && pos >= range.from && pos <= range.to ? [{ id, length: range.to - range.from }] : [];
  });
  return hits.sort((a, b) => a.length - b.length)[0]?.id ?? null;
}

/** Threads with quotes that lead back to where their text is now, for saving. */
export function anchorThreads(state: EditorState, threads: readonly CommentThread[]): CommentThread[] {
  const flat = flattenDoc(state.doc);
  return threads.map(thread => {
    const range = commentRange(state, thread.id);
    if (!range) return thread;
    const now = computeAnchor(flat, range);
    const found = resolveThreadRange(flat, thread);
    const leadsBack = found?.from === range.from && found.to === range.to;
    return leadsBack && now.quote === thread.quote ? thread : { ...thread, ...now };
  });
}
