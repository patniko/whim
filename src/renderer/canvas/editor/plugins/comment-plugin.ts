import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import type { EditorState, Transaction } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { CanvasThreadAgentStatus, CommentThread } from '../../types';
import { computeAnchor, flattenDoc, resolveThreadRange, type FlatDoc, type TextRange } from '../anchor';
import { safePluginApply } from './plugin-utils';

interface CommentRange extends TextRange {
  /** The text was just typed over, so what follows at its end belongs to it too. */
  open?: boolean;
}

interface CommentState {
  threads: readonly CommentThread[];
  statuses: readonly CanvasThreadAgentStatus[];
  activeId: string | null;
  /** Where the text of each thread is now. A thread whose text is gone has none. */
  ranges: ReadonlyMap<string, CommentRange>;
  set: DecorationSet;
}

export type CommentUpdate = Partial<Pick<CommentState, 'threads' | 'statuses' | 'activeId'>>;

export const commentPluginKey = new PluginKey<CommentState>('whim-comments');

/** Move a range along with an edit, or return null when its text was taken out. */
function follow({ from, to, open }: CommentRange, tr: Transaction): CommentRange | null {
  for (const map of tr.mapping.maps) {
    let typedOver = false;
    map.forEach((start, end, newStart, newEnd) => {
      if (start === from && end === to && newEnd > newStart) typedOver = true;
    });
    [from, to] = [map.map(from, 1), map.map(to, open ? 1 : -1)];
    open ||= typedOver;
    if (from >= to) return null;
  }
  return { from, to, open };
}

function locate(doc: ProseNode, threads: readonly CommentThread[], known: CommentState['ranges'], tr: Transaction) {
  const ranges = new Map<string, CommentRange>();
  let flat: FlatDoc | undefined;
  for (const thread of threads) {
    const range = known.get(thread.id);
    // Text that was taken out can come back, by undoing it or pasting it elsewhere.
    const next = (range && follow(range, tr)) ?? resolveThreadRange(flat ??= flattenDoc(doc), thread);
    if (next) ranges.set(thread.id, next);
  }
  return ranges;
}

function buildSet(doc: ProseNode, { threads, statuses, activeId, ranges }: Omit<CommentState, 'set'>): DecorationSet {
  const statusByThread = new Map(statuses.map(({ threadId, status }) => [threadId, status]));
  return DecorationSet.create(doc, threads.flatMap(({ id, resolvedAt }) => {
    const range = ranges.get(id);
    if (!range) return [];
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
    apply(tr, value, _oldState, { doc }): CommentState {
      return safePluginApply('comments', value, () => {
        const update = tr.getMeta(commentPluginKey) as CommentUpdate | undefined;
        if (!update && !tr.docChanged) {
          if (!tr.selectionSet || ![...value.ranges.values()].some(({ open }) => open)) return value;
          // Once the caret moves, typing next to the text is no longer replacing it.
          return { ...value, ranges: new Map([...value.ranges].map(([id, { from, to }]) => [id, { from, to }])) };
        }
        const next = { ...value, ...update };
        if (tr.docChanged || update?.threads) next.ranges = locate(doc, next.threads, value.ranges, tr);
        return { ...next, set: buildSet(doc, next) };
      });
    },
  },
  props: {
    decorations: state => commentPluginKey.getState(state)?.set,
  },
});

export function commentRange(state: EditorState, threadId: string): TextRange | null {
  return commentPluginKey.getState(state)?.ranges.get(threadId) ?? null;
}

/** The thread on the text at `pos`. Of several, the one on the shortest text. */
export function commentAt(state: EditorState, pos: number): string | null {
  const hits = [...commentPluginKey.getState(state)?.ranges ?? []].filter(([, { from, to }]) => pos >= from && pos <= to);
  return hits.sort(([, a], [, b]) => (a.to - a.from) - (b.to - b.from))[0]?.[0] ?? null;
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
