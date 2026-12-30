import { closeHistory } from '@milkdown/kit/prose/history';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey, Selection, type EditorState, type Transaction } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view';
import type { TextRange } from './anchor';

interface Place extends TextRange {
  id: number;
  label?: string;
  /** What goes here gets a paragraph of its own. */
  block?: boolean;
}

type PlaceChange = { hold: Place } | { release: number } | { move: Omit<Place, 'block'> };

const placesKey = new PluginKey<Place[]>('whim-places');

function placeMarker(label: string): HTMLElement {
  const marker = document.createElement('span');
  marker.className = 'md-place';
  marker.textContent = label;
  return marker;
}

/**
 * Keeps hold of places that something will be put in later, such as a file that
 * is still being added, while the text around them changes.
 */
export const placesPlugin = new Plugin<Place[]>({
  key: placesKey,
  state: {
    init: () => [],
    apply(tr, places) {
      let next = places;
      if (tr.docChanged && places.length) {
        next = places.map(place => {
          // What is typed at an empty place goes after it.
          const from = tr.mapping.map(place.from, place.from === place.to ? -1 : 1);
          return { ...place, from, to: Math.max(from, tr.mapping.map(place.to, -1)) };
        });
      }
      const change = tr.getMeta(placesKey) as PlaceChange | undefined;
      if (!change) return next;
      if ('hold' in change) return [...next, change.hold];
      if ('release' in change) return next.filter(place => place.id !== change.release);
      return next.map(place => place.id === change.move.id ? { ...place, ...change.move } : place);
    },
  },
  props: {
    decorations(state) {
      const labelled = placesKey.getState(state)?.filter(place => place.label) ?? [];
      return DecorationSet.create(state.doc, labelled.map(({ id, to, label }) =>
        Decoration.widget(to, () => placeMarker(label!), { side: 1, key: `place-${id}-${label}`, ignoreSelection: true })));
    },
  },
});

export function holdPlace(view: EditorView, place: Place): void {
  view.dispatch(view.state.tr.setMeta(placesKey, { hold: place } satisfies PlaceChange));
}

export function releasePlace(view: EditorView, id: number): void {
  view.dispatch(view.state.tr.setMeta(placesKey, { release: id } satisfies PlaceChange));
}

export function findPlace(state: EditorState, id: number): Place | null {
  return placesKey.getState(state)?.find(place => place.id === id) ?? null;
}

const isBlankParagraph = (node: ProseNode | null) => node?.type.name === 'paragraph' && node.content.size === 0;

/** Add blocks below the one `pos` is in, or in place of it when it is an empty paragraph. */
function insertBlocks(tr: Transaction, pos: number, content: ProseNode): number {
  const $pos = tr.doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    const container = $pos.node(depth - 1);
    const index = $pos.index(depth - 1);
    const replaces = isBlankParagraph($pos.node(depth));
    if (!container.canReplace(replaces ? index : index + 1, index + 1, content.content)) continue;
    const from = replaces ? $pos.before(depth) : $pos.after(depth);
    tr.replaceWith(from, $pos.after(depth), content.content);
    return from + content.content.size;
  }
  const { doc } = tr;
  const from = isBlankParagraph(doc.lastChild) ? doc.content.size - doc.lastChild!.nodeSize : doc.content.size;
  tr.replaceWith(from, doc.content.size, content.content);
  return from + content.content.size;
}

/**
 * Put parsed Markdown in a range, or at the end of the document without one. A
 * single paragraph joins the text there unless `block` is set. A held place moves
 * to the end of what was inserted.
 */
export function insertContent(
  view: EditorView,
  content: ProseNode,
  range: TextRange | null,
  { block, place, label }: { block?: boolean; place?: number; label?: string },
): void {
  const { tr } = view.state;
  const only = content.childCount === 1 ? content.firstChild! : null;
  const parent = range && tr.doc.resolve(range.from).parent;
  let end: number;
  if (range && !block && only?.type.name === 'paragraph' && parent?.inlineContent && !parent.type.spec.code) {
    tr.replaceWith(range.from, range.to, only.content);
    end = range.from + only.content.size;
  } else {
    end = insertBlocks(tr, range ? range.to : tr.doc.content.size, content);
  }
  if (place === undefined) {
    tr.setSelection(Selection.near(tr.doc.resolve(end), -1)).scrollIntoView();
  } else {
    const at = Selection.near(tr.doc.resolve(end), -1).to;
    tr.setMeta(placesKey, { move: { id: place, from: at, to: at, label } } satisfies PlaceChange);
  }
  view.dispatch(closeHistory(tr));
}
