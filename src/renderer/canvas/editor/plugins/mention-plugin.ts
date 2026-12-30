import { Plugin, PluginKey, type EditorState } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view';
import type { TextRange } from '../anchor';
import { isUserEdit } from './plugin-utils';

interface Mention extends TextRange {
  handle: string;
}

export interface MentionRequest {
  handle: string;
  /** The line from the mention on, so the request comes right after the handle. */
  text: string;
  /** Where the line starts in the document. */
  position: number;
}

const mentionKey = new PluginKey<Mention[]>('whim-mentions');

/** The mention that ends right before the caret, once a space or line break follows it. */
function mentionBeforeCaret(state: EditorState, handles: readonly string[]): Mention | null {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.spec.code) return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\n');
  const handle = /(?:^|\s)@([\w-]+)\s$/.exec(before)?.[1];
  if (!handle || !handles.includes(handle)) return null;
  const to = $from.pos - 1;
  const from = to - handle.length - 1;
  return state.doc.rangeHasMark(from, to, state.schema.marks.inlineCode) ? null : { handle, from, to };
}

/** Mentions on the caret's line that would start now: the caret is at the end, after a request. */
function readyMentions(state: EditorState): MentionRequest[] {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parentOffset < $from.parent.content.size) return [];
  return (mentionKey.getState(state) ?? []).filter(({ from, to }) =>
    from >= $from.start() && to <= $from.pos && state.doc.textBetween(to, $from.pos, undefined, ' ').trim(),
  ).map(({ handle, from }) => ({
    handle,
    text: state.doc.textBetween(from, $from.pos, undefined, '\n').trim(),
    position: $from.before(),
  }));
}

/**
 * Remembers which agents were mentioned since the canvas was opened. Pressing
 * Enter at the end of the line starts them, once. Mentions that were already in
 * the file stay text.
 */
export function mentionPlugin(getHandles: () => readonly string[]) {
  return new Plugin<Mention[]>({
    key: mentionKey,
    state: {
      init: () => [],
      apply(tr, mentions, _oldState, state) {
        const startedLine = tr.getMeta(mentionKey) as TextRange | undefined;
        if (startedLine) return mentions.filter(({ from }) => from < startedLine.from || from > startedLine.to);
        if (!tr.docChanged) return mentions;
        const kept = mentions
          .map(mention => ({ ...mention, from: tr.mapping.map(mention.from, 1), to: tr.mapping.map(mention.to, -1) }))
          .filter(({ handle, from, to }) => from < to && state.doc.textBetween(from, to) === `@${handle}`);
        const typed = isUserEdit(tr) ? mentionBeforeCaret(state, getHandles()) : null;
        return typed && !kept.some(({ from }) => from === typed.from) ? [...kept, typed] : kept;
      },
    },
    props: {
      decorations(state) {
        const ready = readyMentions(state);
        if (!ready.length) return null;
        const { $from } = state.selection;
        return DecorationSet.create(state.doc, [Decoration.node($from.before(), $from.after(), {
          class: 'md-mention-ready',
          'data-hint': `↵ starts ${ready.map(({ handle }) => `@${handle}`).join(' and ')}`,
        })]);
      },
    },
  });
}

/** Take the mentions that Enter starts here. They won't start a second time. */
export function takeReadyMentions(view: EditorView): MentionRequest[] {
  const ready = readyMentions(view.state);
  if (ready.length) {
    const { $from } = view.state.selection;
    view.dispatch(view.state.tr.setMeta(mentionKey, { from: $from.start(), to: $from.pos } satisfies TextRange));
  }
  return ready;
}
