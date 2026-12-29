import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  Editor,
  rootCtx,
  defaultValueCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  parserCtx,
  serializerCtx,
} from '@milkdown/kit/core';
import { commonmark, linkAttr, listItemKeymap } from '@milkdown/kit/preset/commonmark';
import { gfm } from '@milkdown/kit/preset/gfm';
import { clipboard } from '@milkdown/kit/plugin/clipboard';
import { history } from '@milkdown/kit/plugin/history';
import { cursor } from '@milkdown/kit/plugin/cursor';
import { $prose, getMarkdown, setMarkdown } from '@milkdown/kit/utils';
import type { EditorView } from '@milkdown/kit/prose/view';
import { Plugin, PluginKey, Selection, TextSelection, type Command, type EditorState } from '@milkdown/kit/prose/state';
import { Fragment, Slice, type Node as ProseNode } from '@milkdown/kit/prose/model';
import { closeHistory } from '@milkdown/kit/prose/history';
import { MilkdownProvider, Milkdown, useEditor } from '@milkdown/react';
import { DEFAULT_MARKDOWN_TITLE } from '../../../shared/markdown-title';
import { eventMatchesAccelerator } from '../../lib/hotkeys';
import { isWebRemote } from '../../transport-mode';
import { decodeAddress, markdownLink, nextPlace, type TextEditorHandle } from '../text-editor';
import type { CanvasDecoration, CanvasThreadAgentStatus, CommentThread, CommentTrigger, TextAnchor } from '../types';
import { computeAnchor, flattenDoc, type TextRange } from './anchor';
import { EditorToolbar, LinkEditor } from './EditorControls';
import type { FloatingAnchor } from './floating';
import { formatCommand, getFormattingState, markActive, setTextStyle, splitTaskItem, type FormattingState } from './formatting';
import type { FormatMark, Rect } from './geometry';
import { applyLink, getLinkTarget, linkEditingKey, linkEditingPlugin, linkSelection, normalizeLinkUrl, pasteLink, type LinkTarget } from './links';
import { configureMarkdown, rangeMarkdown } from './markdown';
import { detectMentionBeforeCaret, type TextMentionQuery } from './mentions';
import { findPlace, holdPlace, insertContent, placesPlugin, releasePlace } from './places';
import {
  anchorThreads, commentAt, commentPlugin, commentPluginKey, commentRange, type CommentUpdate,
} from './plugins/comment-plugin';
import { hostDecorationPlugin, decorationPluginKey } from './plugins/decoration-plugin';
import { createImageNodeView, type ImageSrcResolver } from './plugins/image-view';
import { createListItemNodeView } from './plugins/list-item-view';
import { mentionPlugin, takeReadyMentions, type MentionRequest } from './plugins/mention-plugin';
import { isUserEdit } from './plugins/plugin-utils';
import { presencePlugin, presencePluginKey, type NamedPresence } from './plugins/presence-plugin';
import { typingEffectsPlugin } from './plugins/typing-effects-plugin';
import { codeBlockWithMeta, inclusiveInlineCode } from './schema';

/** Long enough to tell a click that follows a link from the first half of a double-click. */
const DOUBLE_CLICK_MS = 300;

/**
 * Host callbacks must not abort the editor's transaction or DOM-event pipeline.
 * Report failures without disabling typing, autosave, or subsequent selections.
 */
function runIsolated<T>(where: string, fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    console.error(`[canvas editor] ${where} callback failed:`, err);
    return undefined;
  }
}

export interface MilkdownEditorHandle extends TextEditorHandle {
  getSelectedMarkdown(): string;
  /** What to find the text at a held place by, or null when there is none left. */
  getTextAnchor(place: number): { quote: string; anchor: TextAnchor } | null;
  /** The given comment threads, quoting their text as it is now. */
  anchorThreads(threads: readonly CommentThread[]): CommentThread[];
  /** Attach floating UI to part of the document. */
  anchor(find: (state: EditorState) => TextRange | null): FloatingAnchor;
  applyMention(handle: string, query: TextMentionQuery): void;
  toggleMark(mark: FormatMark): void;
  openLinkEditor(): void;
}

export interface MilkdownEditorProps {
  /** The text at creation. Later changes come in through the handle. */
  initialContent: string;
  readOnly?: boolean;
  theme: 'light' | 'dark';
  /** The user changed the text. */
  onEdit?: () => void;
  /** The user changed the first block with text, which a title comes from. */
  onTitleEdit?: (markdown: string) => void;
  decorations?: readonly CanvasDecoration[];
  presence?: readonly NamedPresence[];
  commentThreads?: readonly CommentThread[];
  commentAgentStatuses?: readonly CanvasThreadAgentStatus[];
  activeCommentId?: string | null;
  commentTrigger?: CommentTrigger;
  /** Agents that can be started by mentioning them in the text. */
  mentionHandles?: readonly string[];
  /** Resolve workspace-relative image srcs into displayable URLs. */
  resolveImageSrc?: ImageSrcResolver;
  /** Files were dropped on the text. */
  onDropFiles?: (files: File[], point: { x: number; y: number }) => void;
  /** Keys go here first. Return true for the ones that were used. */
  onKeyDown?: (event: KeyboardEvent) => boolean;
  /** The pointer is over a comment's text, where the user wants that to open it. */
  onCommentHover?: (threadId: string) => void;
  /** The user put the caret in a comment's text, or outside all of them. */
  onCommentActivate?: (threadId: string | null) => void;
  /** Threads whose text is no longer in the document. */
  onUnplacedComments?: (threadIds: string[]) => void;
  /** Whether any text is selected. */
  onSelectionChange?: (hasText: boolean) => void;
  /** The `@`-mention being typed, or null. */
  onMentionQuery?: (query: TextMentionQuery | null) => void;
  onMentionStart?: (request: MentionRequest) => void;
  /** A link was followed, with its raw address. */
  onLinkClick?: (url: string) => void;
  onLinkEditingChange?: (open: boolean) => void;
  onProblem?: (message: string) => void;
}

/** Counts what the user does, so it can be told apart from outside changes. */
const activityKey = new PluginKey<{ edits: number; moves: number }>('whim-activity');

/** Detect an in-progress `@`-mention immediately before a collapsed caret. */
function detectMention(state: EditorState): TextMentionQuery | null {
  const { empty, $from } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code || markActive(state, 'inlineCode')) return null;
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\uFFFC');
  const mention = detectMentionBeforeCaret(textBefore, textBefore.length);
  return mention && { ...mention, from: $from.start() + mention.from, to: $from.pos };
}

/** The heading a `#link` within the document means. Tools differ in how they join its words. */
function findHeading(root: HTMLElement, fragment: string): Element | undefined {
  const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const wanted = letters(decodeAddress(fragment));
  return [...root.querySelectorAll('h1, h2, h3, h4, h5, h6')].find(heading => letters(heading.textContent) === wanted);
}

/** The block a title comes from: the first one that isn't blank. */
function titleBlock(doc: ProseNode): ProseNode | undefined {
  return doc.children.find(node => !node.isTextblock || node.content.size > 0);
}

/** The "Untitled" of a document that says nothing else. It is there to be replaced. */
function placeholderTitle(doc: ProseNode): TextRange | null {
  const only = doc.childCount === 1 ? doc.firstChild! : null;
  return only?.type.name === 'heading' && only.textContent === DEFAULT_MARKDOWN_TITLE ? { from: 1, to: 1 + only.content.size } : null;
}

/**
 * Start a line where the user clicked below the text. Without it, they would go
 * on writing in the title, list or code that is last. It isn't an edit until
 * there is text in it.
 */
function startLineBelow(view: EditorView, event: MouseEvent): boolean {
  const { doc, schema, selection, tr } = view.state;
  const last = doc.lastChild;
  if (event.target !== view.dom || !selection.empty || !last || last.type.name === 'paragraph') return false;
  const block = view.nodeDOM(doc.content.size - last.nodeSize);
  if (!(block instanceof HTMLElement) || event.clientY <= block.getBoundingClientRect().bottom) return false;
  tr.insert(doc.content.size, schema.nodes.paragraph.create()).setMeta('addToHistory', false);
  view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)));
  return true;
}

/** The box around a range. Unlike the coordinates of its ends, it covers every line in between. */
function rangeRect(view: EditorView, { from, to }: TextRange): Rect | null {
  try {
    const range = document.createRange();
    const start = view.domAtPos(from);
    const end = view.domAtPos(to);
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const box = range.getBoundingClientRect();
    if (box.width || box.height) return box;
    const [a, b] = [view.coordsAtPos(from), view.coordsAtPos(to)];
    const { left, top } = a;
    const { right, bottom } = b;
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  } catch {
    return null;
  }
}

/** Paste text as it is, one paragraph per line, without reading it as Markdown. */
function pastePlainText(view: EditorView, text: string): void {
  const { state } = view;
  const { $from } = state.selection;
  const { tr } = state;
  const lines = text.replace(/\r\n?/g, '\n');
  if ($from.parent.type.spec.code || markActive(state, 'inlineCode')) {
    tr.insertText(lines);
  } else {
    const marks = state.storedMarks ?? $from.marks();
    const paragraphs = lines.split(/\n+/).map(line =>
      state.schema.nodes.paragraph.create(null, line ? state.schema.text(line, marks) : null));
    tr.replaceSelection(new Slice(Fragment.from(paragraphs), 1, 1));
  }
  tr.setMeta('paste', true).setMeta('uiEvent', 'paste');
  view.dispatch(closeHistory(tr).scrollIntoView());
}

const MilkdownInner = forwardRef<MilkdownEditorHandle, MilkdownEditorProps>(
  function MilkdownInner(props, ref) {
    const { readOnly = false, theme, decorations, presence, commentThreads, commentAgentStatuses, activeCommentId } = props;
    // The editor is created once, so what it calls back to is read from here.
    const host = useRef(props);
    host.current = props;

    const [initialContent] = useState(props.initialContent);
    /** The last text from outside. Until the editor is ready, this is the document. */
    const contentRef = useRef(initialContent);
    const focusWhenReadyRef = useRef(false);
    /** The caret starts at the top. Until the user puts it somewhere, new text goes at the end. */
    const caretPlacedRef = useRef(false);
    const plainPasteRef = useRef(false);
    const linkTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
    const toolbarRef = useRef<HTMLDivElement>(null);
    const [formatting, setFormatting] = useState<FormattingState | null>(null);
    const [linkTarget, setLinkTarget] = useState<LinkTarget | null>(null);

    const openLinkAt = useCallback((view: EditorView): boolean => {
      const target = getLinkTarget(view.state);
      if (!target) return false;
      view.dispatch(view.state.tr.setMeta(linkEditingKey, target));
      setLinkTarget(target);
      return true;
    }, []);

    useEffect(() => {
      host.current.onLinkEditingChange?.(linkTarget !== null);
      return () => host.current.onLinkEditingChange?.(false);
    }, [linkTarget]);
    useEffect(() => () => clearTimeout(linkTimerRef.current), []);

    const { loading, get } = useEditor((root) => {
      const reportSelection = ({ state }: EditorView, byUser: boolean) => {
        const { from, to, empty } = state.selection;
        const waiting = !caretPlacedRef.current && !!placeholderTitle(state.doc);
        host.current.onSelectionChange?.(!empty && !waiting && !!state.doc.textBetween(from, to, '\n', '\uFFFC').trim());
        host.current.onMentionQuery?.(detectMention(state));
        // An outside change must not close a comment the user is writing in.
        if (byUser && empty) host.current.onCommentActivate?.(commentAt(state, from));
      };

      const reportUnplaced = ({ state }: EditorView) => {
        const { threads } = commentPluginKey.getState(state)!;
        host.current.onUnplacedComments?.(threads.filter(({ id }) => !commentRange(state, id)).map(({ id }) => id));
      };

      const onKeyDown = (view: EditorView, event: KeyboardEvent): boolean => {
        if (host.current.onKeyDown?.(event)) return true;
        const { platform } = navigator;
        plainPasteRef.current = event.shiftKey && (event.metaKey || event.ctrlKey) && (event.code === 'KeyV' || event.key.toLowerCase() === 'v');
        // On macOS nothing turns ⇧⌘V into a paste; Electron's menu uses ⌥⇧⌘V.
        if (!isWebRemote() && /mac/i.test(platform) && eventMatchesAccelerator(event, 'Command+Shift+V', platform)) {
          plainPasteRef.current = false;
          navigator.clipboard.readText().then(
            text => { if (text && !view.isDestroyed) pastePlainText(view, text); },
            () => host.current.onProblem?.('Couldn’t read the clipboard. Press ⌥⇧⌘V to paste without formatting.'),
          );
          return true;
        }
        if (event.altKey && event.key === 'F10') {
          toolbarRef.current?.querySelector<HTMLElement>('select:not(:disabled), button:not(:disabled)')?.focus();
          return true;
        }
        if (eventMatchesAccelerator(event, 'CommandOrControl+K', platform)) {
          openLinkAt(view);
          return true;
        }
        const shortcuts = [
          ['CommandOrControl+B', 'strong'],
          ['CommandOrControl+I', 'emphasis'],
          ['CommandOrControl+E', 'inlineCode'],
          ['CommandOrControl+Shift+X', 'strikethrough'],
          ['CommandOrControl+Alt+8', 'bulletList'],
          ['CommandOrControl+Alt+7', 'orderedList'],
          ['CommandOrControl+Alt+9', 'taskList'],
        ] as const;
        for (const [shortcut, action] of shortcuts) {
          if (eventMatchesAccelerator(event, shortcut, platform)) {
            formatCommand(action)(view.state, view.dispatch, view);
            return true;
          }
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
          for (const request of takeReadyMentions(view)) host.current.onMentionStart?.(request);
          return splitTaskItem(view.state, view.dispatch, view);
        }
        return false;
      };

      const onClick = (view: EditorView, event: MouseEvent): boolean => {
        if (!readOnly && startLineBelow(view, event)) return true;
        const link = (event.target as HTMLElement | null)?.closest?.('a');
        const href = link?.getAttribute('data-canvas-href') || link?.getAttribute('href');
        if (!href) return false;
        event.preventDefault();
        clearTimeout(linkTimerRef.current);
        const follow = () => runIsolated('linkClick', () => {
          const heading = href.startsWith('#') && findHeading(view.dom, href.slice(1));
          if (heading) heading.scrollIntoView({ block: 'start', behavior: 'smooth' });
          else host.current.onLinkClick?.(href);
        });
        const selecting = () => event.detail > 1 || !view.state.selection.empty || document.getSelection()?.isCollapsed === false;
        if (event.metaKey || event.ctrlKey) follow();
        // Selecting text, or double-clicking a word, is how a link is edited.
        else if (!selecting()) linkTimerRef.current = setTimeout(() => { if (!selecting()) follow(); }, DOUBLE_CLICK_MS);
        return true;
      };

      return Editor.make()
        .config((ctx) => {
          ctx.set(rootCtx, root);
          ctx.set(defaultValueCtx, initialContent);
          configureMarkdown(ctx, () => contentRef.current);
          // Milkdown also gives Delete the job of Backspace at the start of an item,
          // which joins it to the item above.
          ctx.update(listItemKeymap.key, keys => ({
            ...keys, LiftFirstListItem: { ...keys.LiftFirstListItem, shortcuts: 'Backspace' },
          }));
          // Milkdown excludes app/file schemes from native hrefs. These links
          // still need their supported destination for the host's click router.
          ctx.set(linkAttr.key, mark => {
            const href = normalizeLinkUrl(mark.attrs.href);
            return href && /^(?:whim|file):/.test(href) ? { 'data-canvas-href': href } : {};
          });
          ctx.update(editorViewOptionsCtx, (prev) => ({
            ...prev,
            editable: () => !readOnly,
            attributes: {
              class: 'milkdown-prose',
              spellcheck: 'true',
              'aria-label': 'Canvas text',
            },
            nodeViews: {
              ...prev.nodeViews,
              image: createImageNodeView(src => host.current.resolveImageSrc?.(src) ?? Promise.resolve(null)),
              list_item: createListItemNodeView,
            },
            handlePaste: (view, event) => {
              const plain = plainPasteRef.current;
              plainPasteRef.current = false;
              const text = event.clipboardData?.getData('text/plain');
              if (text && (plain || view.state.selection.$from.parent.type.spec.code || markActive(view.state, 'inlineCode'))) {
                pastePlainText(view, text);
                return true;
              }
              return pasteLink(view, event);
            },
            handleDrop: (view, event) => {
              // Dragging a picture to another place in the text can bring its file along.
              const files = view.dragging ? [] : Array.from(event.dataTransfer?.files ?? []);
              if (files.length) host.current.onDropFiles?.(files, { x: event.clientX, y: event.clientY });
              return files.length > 0;
            },
            handleKeyDown: (view, event) => runIsolated('keydown', () => onKeyDown(view, event)) ?? false,
            handleDOMEvents: {
              ...prev.handleDOMEvents,
              keydown: (view, event) => {
                if (!event.metaKey && !event.ctrlKey) caretPlacedRef.current = true;
                // ProseMirror marks every Escape as handled, and then it can't close the canvas.
                return event.key === 'Escape' && !view.composing;
              },
              mousedown: () => { caretPlacedRef.current = true; },
              blur: () => { runIsolated('blur', () => host.current.onMentionQuery?.(null)); },
              click: onClick,
              mouseover: (view, event) => runIsolated('commentHover', () => {
                if (host.current.commentTrigger !== 'hover-or-caret') return false;
                if (!(event.target as HTMLElement | null)?.closest?.('.whim-comment')) return false;
                const pos = view.posAtCoords({ left: event.clientX, top: event.clientY });
                const threadId = pos && commentAt(view.state, pos.pos);
                if (threadId) host.current.onCommentHover?.(threadId);
                return false;
              }) ?? false,
            },
          }));
        })
        .use(commonmark)
        .use(inclusiveInlineCode)
        .use(codeBlockWithMeta)
        .use(gfm)
        .use(clipboard)
        .use(history)
        .use(cursor)
        .use(typingEffectsPlugin)
        .use(hostDecorationPlugin)
        .use($prose(() => commentPlugin))
        .use($prose(() => presencePlugin))
        .use($prose(() => placesPlugin))
        .use($prose(() => mentionPlugin(() => host.current.mentionHandles ?? [])))
        .use($prose(() => linkEditingPlugin))
        .use($prose((ctx) => new Plugin({
          key: activityKey,
          state: {
            init: () => ({ edits: 0, moves: 0 }),
            apply: (tr, { edits, moves }) => ({
              edits: edits + Number(isUserEdit(tr)),
              moves: moves + Number(isUserEdit(tr) || (tr.selectionSet && !tr.docChanged)),
            }),
          },
          view(view) {
            const update = (view: EditorView, previous?: EditorState) => {
              const activity = activityKey.getState(view.state)!;
              const before = previous && activityKey.getState(previous);
              if (previous && before && activity.edits !== before.edits) {
                runIsolated('edit', () => host.current.onEdit?.());
                const title = titleBlock(view.state.doc);
                if (title && title !== titleBlock(previous.doc)) runIsolated('titleEdit', () =>
                  host.current.onTitleEdit?.(ctx.get(serializerCtx)(view.state.schema.topNodeType.create(null, title))));
              }
              runIsolated('formattingUpdated', () => {
                const next = getFormattingState(view.state);
                setFormatting(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
              });
              if (previous && commentPluginKey.getState(previous)?.ranges !== commentPluginKey.getState(view.state)?.ranges) {
                runIsolated('commentsUpdated', () => reportUnplaced(view));
              }
              if (!previous || previous.doc !== view.state.doc || !previous.selection.eq(view.state.selection)) {
                runIsolated('selectionUpdated', () => reportSelection(view, !!before && activity.moves !== before.moves));
              }
            };
            update(view);
            return { update };
          },
        })));
    }, []);

    const viewOf = () => get()?.ctx.get(editorViewCtx);

    const focusText = (view: EditorView) => {
      const title = caretPlacedRef.current ? null : placeholderTitle(view.state.doc);
      if (title) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, title.from, title.to)));
      view.focus();
    };

    const runCommand = (command: Command) => {
      const view = viewOf();
      if (!view) return;
      command(view.state, view.dispatch, view);
      view.focus();
    };

    const openLinkEditor = () => {
      const view = viewOf();
      if (view) openLinkAt(view);
    };

    const cancelLink = () => {
      const view = viewOf();
      view?.dispatch(view.state.tr.setMeta(linkEditingKey, null));
      view?.focus();
      setLinkTarget(null);
    };

    const showContent = () => {
      const applied = get()?.action(setMarkdown(contentRef.current, {
        addToHistory: false,
        // The document here has ids on its headings, and freshly parsed text doesn't.
        ignoreAttrs: { heading: ['id'] },
        deferWhileComposing: false,
      }));
      if (applied === false) throw new Error('The text could not be shown');
    };

    useEffect(() => {
      if (loading) return;
      if (contentRef.current !== initialContent) runIsolated('content', showContent);
      if (focusWhenReadyRef.current) focusText(viewOf()!);
    }, [loading]); // eslint-disable-line react-hooks/exhaustive-deps

    const dispatchMeta = (key: PluginKey, value: unknown) => {
      const view = loading ? undefined : viewOf();
      view?.dispatch(view.state.tr.setMeta(key, value));
    };
    /* eslint-disable react-hooks/exhaustive-deps -- `get` is stable, `dispatchMeta` only wraps it. */
    useEffect(() => dispatchMeta(decorationPluginKey, decorations ?? []), [loading, decorations]);
    useEffect(() => dispatchMeta(presencePluginKey, presence ?? []), [loading, presence]);
    useEffect(() => {
      dispatchMeta(commentPluginKey, {
        threads: commentThreads ?? [], statuses: commentAgentStatuses ?? [], activeId: activeCommentId ?? null,
      } satisfies CommentUpdate);
    }, [loading, commentThreads, commentAgentStatuses, activeCommentId]);
    /* eslint-enable react-hooks/exhaustive-deps */

    useImperativeHandle(ref, () => {
      const isPlaced = ({ state }: EditorView) => caretPlacedRef.current || !state.selection.empty;

      const insert: MilkdownEditorHandle['insert'] = (markdown, { place, block, label } = {}) => {
        const view = viewOf();
        if (!view) return;
        const content = get()!.ctx.get(parserCtx)(markdown);
        if (place === undefined) {
          insertContent(view, content, isPlaced(view) ? view.state.selection : null, { block });
          view.focus();
        } else {
          const held = findPlace(view.state, place);
          insertContent(view, content, held, { block: block || held?.block, place, label });
        }
      };

      return {
        getMarkdown: () => get()?.action(getMarkdown()) ?? contentRef.current,
        setMarkdown: markdown => {
          contentRef.current = markdown;
          showContent();
        },
        isComposing: () => viewOf()?.composing ?? false,
        getSelectedMarkdown: () => {
          const view = viewOf();
          return view && !view.state.selection.empty ? rangeMarkdown(get()!.ctx, view.state.selection) : '';
        },
        getTextAnchor: place => {
          const state = viewOf()?.state;
          const range = state && findPlace(state, place);
          const found = range && range.from < range.to ? computeAnchor(flattenDoc(state.doc), range) : null;
          return found?.quote.trim() ? found : null;
        },
        anchorThreads: threads => {
          const view = viewOf();
          return view ? anchorThreads(view.state, threads) : [...threads];
        },
        anchor: find => {
          const view = viewOf();
          return {
            rect: () => {
              const range = view && find(view.state);
              return range ? rangeRect(view, range) : null;
            },
            scroller: view?.dom.closest<HTMLElement>('[data-milkdown-root]'),
            content: view?.dom,
          };
        },
        hold: (label, point) => {
          const place = nextPlace();
          const view = viewOf();
          if (!view) return place;
          const { doc, selection } = view.state;
          const at = point && view.posAtCoords({ left: point.x, top: point.y });
          if (at) {
            const { to } = Selection.near(doc.resolve(at.pos));
            holdPlace(view, { id: place, from: to, to, label });
          } else if (!point && isPlaced(view)) {
            holdPlace(view, { id: place, from: selection.from, to: selection.to, label });
          } else {
            const { to } = Selection.atEnd(doc);
            holdPlace(view, { id: place, from: to, to, label, block: true });
          }
          return place;
        },
        release: place => {
          const view = viewOf();
          if (view) releasePlace(view, place);
        },
        insert,
        insertLink: (label, address) => {
          const view = viewOf();
          if (!view) return;
          if (linkSelection(view, address)) {
            view.focus();
            return;
          }
          // Something that can't be a link, such as an image, stays next to it.
          if (!view.state.selection.empty) runCommand((state, dispatch) => {
            dispatch?.(state.tr.setSelection(TextSelection.near(state.selection.$to)));
            return true;
          });
          insert(markdownLink(label, address));
        },
        applyMention: (handle, { from, to }) => {
          const view = viewOf();
          // The text can have changed since the list was shown.
          if (!view || to > view.state.doc.content.size || !view.state.doc.textBetween(from, to).startsWith('@')) return;
          view.dispatch(view.state.tr.insertText(`@${handle} `, from, to));
          view.focus();
        },
        toggleMark: mark => runCommand(formatCommand(mark)),
        openLinkEditor,
        focus: () => {
          const view = viewOf();
          if (view) focusText(view);
          else focusWhenReadyRef.current = true;
        },
      };
    });

    return (
      <div className="md-editor">
        {!readOnly && (
          <EditorToolbar
            ref={toolbarRef}
            state={formatting}
            onAction={action => runCommand(formatCommand(action))}
            onTextStyle={style => runCommand(setTextStyle(style))}
            onLink={openLinkEditor}
            onReturnToEditor={() => viewOf()?.focus()}
          />
        )}
        <Milkdown />
        {linkTarget && (
          <LinkEditor
            target={linkTarget}
            theme={theme}
            onApply={(href, text) => {
              const view = viewOf();
              if (!view) return 'The editor is not ready. Try again.';
              const error = applyLink(view, href, text);
              if (!error) setLinkTarget(null);
              return error;
            }}
            onCancel={cancelLink}
            onOpen={props.onLinkClick}
          />
        )}
      </div>
    );
  },
);

/**
 * Milkdown-based WYSIWYG markdown editor. It is created once from
 * `initialContent`; after that the canvas drives it through its handle.
 */
export const MilkdownEditor = forwardRef<MilkdownEditorHandle, MilkdownEditorProps>(
  function MilkdownEditor(props, ref) {
    return (
      <MilkdownProvider>
        <MilkdownInner ref={ref} {...props} />
      </MilkdownProvider>
    );
  },
);
