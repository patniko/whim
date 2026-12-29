import React, { useState, useRef, useCallback, useEffect, useMemo, useImperativeHandle, forwardRef } from 'react';
import { editProperties, joinCanvasDocument, splitCanvasDocument } from '../../shared/canvas-document';
import { hasDisplayableFrontmatter, tryParseFrontmatter } from '../../shared/frontmatter';
import type { AgentPersona, CanvasSaveResult } from '../../shared/ipc-contract';
import { deriveMarkdownTitle } from '../../shared/markdown-title';
import type { WhimAPI } from '../../shared/whim-api';
import { eventMatchesAccelerator } from '../lib/hotkeys';
import { isWebRemote } from '../transport-mode';
import { addFile, fileMarkdown, pastedFiles } from './attachments';
import { extractMentions, newThreadId } from './editor/comments';
import { SelectionToolbar, CommentComposer, CommentPopover, UnplacedComments } from './editor/CommentUI';
import type { FloatingAnchor } from './editor/floating';
import { MentionPopup } from './editor/MentionUI';
import { filterMentionCandidates, type TextMentionQuery } from './editor/mentions';
import { MilkdownEditor, type MilkdownEditorHandle } from './editor/MilkdownEditor';
import { findPlace } from './editor/places';
import { commentRange } from './editor/plugins/comment-plugin';
import { FrontmatterEditor } from './FrontmatterEditor';
import { OpenDocument } from './open-document';
import { followLink } from './open-link';
import { RawEditor } from './RawEditor';
import { SpaceLinkPicker, type SpaceResult } from './SpaceLinkPicker';
import { decodeAddress, escapeMarkdown, type TextEditorHandle } from './text-editor';
import type {
  CanvasUser,
  CanvasPresence,
  CanvasAgentInteraction,
  CanvasDecoration,
  CanvasThreadAgentStatus,
  CommentThread,
  CommentTrigger,
  TextAnchor,
} from './types';
import { VoiceRecorderButton, toSamples, type VoiceRecorderHandle } from './VoiceRecorderButton';

declare const whimAPI: WhimAPI;

export interface MentionEvent {
  handles: string[];
  commentBody: string;
  quote: string;
  anchor: { prefix?: string; suffix?: string };
  threadId: string | null;
}

export interface MarkdownCanvasProps {
  spaceId: string;
  /** The exact text of the file. */
  initialContent: string;
  /** Show it, for example an earlier version, without any way to change it. */
  readOnly?: boolean;
  theme: 'light' | 'dark';
  personas?: AgentPersona[];
  agentThreadStatuses?: CanvasThreadAgentStatus[];
  agentInteractions?: readonly CanvasAgentInteraction[];
  onDirtyChange: (dirty: boolean) => void;
  onSaveStatus: (status: string) => void;
  onAgentMentioned?: (event: MentionEvent) => void;
  /** Enter was pressed after `@handle request`. `text` is the line from the mention on. */
  onInlineMention?: (handle: string, text: string, position: number) => void;
  onForkSelection?: (markdown: string) => void;
  /** `replaceSelection` swaps exactly what was selected for the Markdown it is given. */
  onExtractToPage?: (markdown: string, replaceSelection: (markdown: string) => void) => void;
  titleFallback?: string;
  onTitleChange?: (title: string) => void;
}

export type EditorMode = 'rendered' | 'raw';

export interface MarkdownCanvasHandle {
  save(): Promise<CanvasSaveResult>;
  /** Wrap up everything that is still going on, and save it. */
  finish(): Promise<CanvasSaveResult>;
  getContent(): string;
  getEditorMode(): EditorMode;
  toggleMode(): { mode: EditorMode };
  setTheme(theme: 'light' | 'dark'): void;
  updatePresence(presence: CanvasPresence[]): void;
  updateAgentThreadStatuses(statuses: CanvasThreadAgentStatus[]): void;
  updateAgentInteractions(interactions: readonly CanvasAgentInteraction[]): void;
  updateDecorations(decorations: readonly CanvasDecoration[]): void;
  updateAgentUsers(users: CanvasUser[]): void;
  updateFrontmatter(frontmatter: Record<string, unknown>): void;
  /** Show text that is in the file already. */
  replaceContent(content: string): void;
  insertLink(label: string, address: string): void;
  replaceSelection(markdown: string): void;
  getSelectedText(): string;
  focus(): void;
}

const PROPERTIES_PROBLEM = 'whim can’t read the properties at the top of this canvas. Switch to raw Markdown to fix them.';
const NONE: never[] = [];
const NOTICE_MS = 6000;
/** How long closing waits for a file or transcript that is on its way. */
const FINISH_WAIT_MS = 10_000;

/** State that handlers can read back before the next render. */
function useSyncedState<T>(initial: T) {
  const [value, setValue] = useState(initial);
  const ref = useRef(value);
  const set = useCallback((next: T) => {
    ref.current = next;
    setValue(next);
  }, []);
  return [value, set, ref] as const;
}

export const MarkdownCanvas = forwardRef<MarkdownCanvasHandle, MarkdownCanvasProps>(
  function MarkdownCanvas(props, ref) {
    const { spaceId, initialContent, readOnly = false, personas = NONE } = props;
    const host = useRef(props);
    host.current = props;

    const [initial] = useState(() => splitCanvasDocument(initialContent));
    const [properties, setProperties, propertiesRef] = useSyncedState(initial.properties);
    const [threads, setThreads, threadsRef] = useSyncedState<readonly CommentThread[]>(initial.threads);
    const [mode, setMode, modeRef] = useSyncedState<EditorMode>('rendered');
    const [theme, setTheme] = useState(props.theme);
    /** What the current editor started with: the body when rendered, the whole file when raw. */
    const startTextRef = useRef(initial.body);
    const renderedRef = useRef<MilkdownEditorHandle>(null);
    const rawRef = useRef<TextEditorHandle>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const recorderRef = useRef<VoiceRecorderHandle>(null);

    const [presence, setPresence] = useState<CanvasPresence[]>([]);
    const [agentUsers, setAgentUsers] = useState<CanvasUser[]>([]);
    const [agentThreadStatuses, setAgentThreadStatuses] = useState(props.agentThreadStatuses ?? []);
    const [agentInteractions, setAgentInteractions] = useState(props.agentInteractions ?? []);
    const [decorations, setDecorations] = useState<readonly CanvasDecoration[]>([]);
    const [commentTrigger, setCommentTrigger] = useState<CommentTrigger>('caret');

    const [isDragging, setIsDragging] = useState(false);
    const [showLinkPicker, setShowLinkPicker] = useState(false);
    const [linkEditing, setLinkEditing] = useState(false);
    const [hasSelection, setHasSelection] = useState(false);
    const [composer, setComposer] = useState<{ place: number; quote: string; anchor: TextAnchor } | null>(null);
    const [activeComment, setActiveComment] = useState<{ id: string; anchor?: FloatingAnchor } | null>(null);
    /** A comment closed with the caret still in its text stays closed until the caret leaves. */
    const dismissedCommentRef = useRef<string | null>(null);
    const replyDraftsRef = useRef(new Map<string, string>());
    const [unplacedIds, setUnplacedIds] = useState<readonly string[]>([]);
    const [mentionQuery, setMentionQuery] = useState<TextMentionQuery | null>(null);
    const [mentionIndex, setMentionIndex] = useState(0);

    const activeEditor = () => modeRef.current === 'raw' ? rawRef.current : renderedRef.current;

    // ── Messages ───────────────────────────────────────────
    const [notice, setNotice] = useState('');
    const [saveProblem, setSaveProblem] = useState('');
    const noticeTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
    const statusTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
    /** Say what could not be done, and what to do about it. */
    const notify = useCallback((message: string) => {
      clearTimeout(noticeTimerRef.current);
      setNotice(message);
      noticeTimerRef.current = setTimeout(() => setNotice(''), NOTICE_MS);
    }, []);
    useEffect(() => () => {
      clearTimeout(noticeTimerRef.current);
      clearTimeout(statusTimerRef.current);
    }, []);

    // ── Document ───────────────────────────────────────────
    const lastTitleRef = useRef<string | null>(null);
    const emitTitle = useCallback((markdown: string) => {
      const title = deriveMarkdownTitle(markdown, host.current.titleFallback);
      if (title === lastTitleRef.current) return;
      lastTitleRef.current = title;
      host.current.onTitleChange?.(title);
    }, []);
    useEffect(() => emitTitle(initialContent), []); // eslint-disable-line react-hooks/exhaustive-deps

    /** The threads, quoting their text as it is now. */
    const currentThreads = () => renderedRef.current?.anchorThreads(threadsRef.current) ?? [...threadsRef.current];

    const documentRef = useRef<OpenDocument>(undefined);
    const openDocument = documentRef.current ??= new OpenDocument(initialContent, {
      read: () => {
        const text = activeEditor()?.getMarkdown() ?? startTextRef.current;
        return modeRef.current === 'raw'
          ? text
          : joinCanvasDocument({ properties: propertiesRef.current, body: text, threads: currentThreads() });
      },
      show: content => {
        const parts = splitCanvasDocument(content);
        const text = modeRef.current === 'raw' ? content : parts.body;
        activeEditor()?.setMarkdown(text);
        startTextRef.current = text;
        setProperties(parts.properties);
        setThreads(parts.threads);
        emitTitle(content);
      },
      isComposing: () => activeEditor()?.isComposing() ?? false,
      write: (content, base) => whimAPI.writeCanvas(spaceId, content, base),
      onDirtyChange: dirty => host.current.onDirtyChange(dirty),
      onStatus: (message, clearAfterMs) => {
        clearTimeout(statusTimerRef.current);
        host.current.onSaveStatus(message);
        if (clearAfterMs) statusTimerRef.current = setTimeout(() => host.current.onSaveStatus(''), clearAfterMs);
      },
      onProblem: setSaveProblem,
    });
    useEffect(() => () => openDocument.close(), [openDocument]);

    const updateThreads = (next: CommentThread[]) => {
      setThreads(next);
      openDocument.edit();
    };

    const updateProperties = (next: Record<string, unknown>) => {
      if (readOnly) return;
      const raw = modeRef.current === 'raw' ? rawRef.current : null;
      const text = raw?.getMarkdown() ?? '';
      const block = raw ? splitCanvasDocument(text).properties : propertiesRef.current;
      const edited = editProperties(block, next);
      if (edited === null) {
        notify(PROPERTIES_PROBLEM);
        return;
      }
      if (raw) raw.setMarkdown(edited + text.slice(block.length));
      setProperties(edited);
      openDocument.edit();
    };

    const toggleMode = (): { mode: EditorMode } => {
      const { content } = openDocument;
      if (modeRef.current === 'rendered') {
        setMentionQuery(null);
        setHasSelection(false);
        setComposer(null);
        setActiveComment(null);
        startTextRef.current = content;
        setMode('raw');
      } else {
        const parts = splitCanvasDocument(content);
        startTextRef.current = parts.body;
        setProperties(parts.properties);
        setThreads(parts.threads);
        setMode('rendered');
      }
      return { mode: modeRef.current };
    };
    useEffect(() => { if (!readOnly) activeEditor()?.focus(); }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps

    // ── Files and voice clips ──────────────────────────────
    /** What closing has to wait for. */
    const workRef = useRef(new Set<Promise<unknown>>());
    const track = (work: Promise<unknown>) => {
      workRef.current.add(work);
      void work
        .catch(error => console.error('[canvas] Could not add to the document:', error))
        .finally(() => workRef.current.delete(work));
    };

    const addFiles = async (files: File[], point?: { x: number; y: number }) => {
      const label = files.length === 1 ? `Adding ${files[0].name}…` : `Adding ${files.length} files…`;
      const place = activeEditor()?.hold(label, point);
      const links: string[] = [];
      const problems: string[] = [];
      for (const file of files) {
        try {
          links.push(fileMarkdown(await addFile(spaceId, file), file.type));
        } catch (error) {
          problems.push((error as Error).message);
        }
      }
      const editor = activeEditor();
      if (links.length) editor?.insert(links.join(' '), { place });
      if (place !== undefined) editor?.release(place);
      if (problems.length) notify(problems.join(' '));
    };

    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
      const onDragOver = (event: DragEvent) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        if (readOnly) event.dataTransfer!.dropEffect = 'none';
        else setIsDragging(true);
      };
      const onDragLeave = (event: DragEvent) => {
        if (!el.contains(event.relatedTarget as Node | null)) setIsDragging(false);
      };
      const onDrop = (event: DragEvent) => {
        setIsDragging(false);
        // The editor takes what is dropped on its text.
        if (event.defaultPrevented || !hasFiles(event)) return;
        event.preventDefault();
        const files = Array.from(event.dataTransfer!.files);
        if (files.length && !readOnly) track(addFiles(files, { x: event.clientX, y: event.clientY }));
      };
      const onPaste = (event: ClipboardEvent) => {
        const files = pastedFiles(event.clipboardData);
        if (!files.length || readOnly || !(event.target as Element).closest('.ProseMirror, .canvas-raw-editor')) return;
        event.preventDefault();
        event.stopPropagation();
        track(addFiles(files));
      };
      el.addEventListener('dragover', onDragOver);
      el.addEventListener('dragleave', onDragLeave);
      el.addEventListener('drop', onDrop);
      // Before the editor, which would take the text that comes with the files.
      el.addEventListener('paste', onPaste, true);
      return () => {
        el.removeEventListener('dragover', onDragOver);
        el.removeEventListener('dragleave', onDragLeave);
        el.removeEventListener('drop', onDrop);
        el.removeEventListener('paste', onPaste, true);
      };
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    const clipPlaceRef = useRef<number>(undefined);
    const releaseClipPlace = () => {
      if (clipPlaceRef.current !== undefined) activeEditor()?.release(clipPlaceRef.current);
      clipPlaceRef.current = undefined;
    };

    const addClip = async (clip: Blob) => {
      const type = 'audio/webm';
      const file = await addFile(spaceId, new File([clip], `voice-${Date.now()}.webm`, { type }));
      const place = clipPlaceRef.current;
      clipPlaceRef.current = undefined;
      activeEditor()?.insert(fileMarkdown(file, type), { place, block: true, label: 'Transcribing…' });
      track(addTranscript(clip, place));
    };

    const addTranscript = async (clip: Blob, place: number | undefined) => {
      try {
        const text = (await whimAPI.transcribe(await toSamples(clip)))?.trim();
        if (text) activeEditor()?.insert(escapeMarkdown(text), { place, block: true });
      } catch (error) {
        console.error('[canvas] Transcription failed:', error);
        notify('The recording was added, but whim couldn’t transcribe it.');
      } finally {
        if (place !== undefined) activeEditor()?.release(place);
      }
    };

    // ── Links ──────────────────────────────────────────────
    useEffect(() => {
      if (readOnly) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (!eventMatchesAccelerator(event, 'CommandOrControl+P', navigator.platform)) return;
        event.preventDefault();
        setShowLinkPicker(shown => !shown);
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [readOnly]);

    const closeLinkPicker = () => {
      setShowLinkPicker(false);
      activeEditor()?.focus();
    };
    const linkSpace = (space: SpaceResult) => {
      closeLinkPicker();
      activeEditor()?.insertLink(space.description || 'Untitled', `whim://space/${space.id}`);
    };

    // Resolve workspace-relative image srcs into object URLs for display.
    const resolveImageSrc = useCallback(async (src: string): Promise<string | null> => {
      // Over the web, point the browser at the attachment endpoint rather than
      // pulling the bytes through the RPC. `canvas:read-file` hands back a
      // JSON array of numbers — roughly four times the size of the image, and
      // one rate-limit token per picture — and then the blob URL it becomes is
      // uncacheable, so every remount re-fetches everything. A plain URL
      // streams once and is cached by the browser.
      if (isWebRemote()) {
        if (!src) return null;
        // Absolute and inline sources are already loadable as they stand.
        if (/^(https?:|data:|blob:|\/)/i.test(src)) return src;
        return `/api/attachment?spaceId=${encodeURIComponent(spaceId)}&path=${encodeURIComponent(decodeAddress(src))}`;
      }
      // Agents write file names both as they are and percent-encoded.
      for (const path of new Set([src, decodeAddress(src)])) {
        const { data, mimeType } = await whimAPI.readFile(spaceId, path);
        if (data) return URL.createObjectURL(new Blob([new Uint8Array(data)], { type: mimeType || 'application/octet-stream' }));
      }
      return null;
    }, [spaceId]);

    // ── Comments ───────────────────────────────────────────
    useEffect(() => {
      const load = () => void whimAPI.getSetting('comment_trigger').then(
        value => setCommentTrigger(value === 'hover-or-caret' ? 'hover-or-caret' : 'caret'),
        () => { /* keep what it was */ },
      );
      load();
      // Settings is another window, so a change there shows up on returning to this one.
      window.addEventListener('focus', load);
      return () => window.removeEventListener('focus', load);
    }, []);

    /** Agents read the file, so what they are asked about has to be in it first. */
    const afterSaving = (start: () => void) => { void openDocument.save().finally(start); };

    const startMentioned = (body: string, { id, quote, anchor }: CommentThread) => {
      const handles = extractMentions(body, personas.map(p => p.handle));
      if (!handles.length) return;
      afterSaving(() => host.current.onAgentMentioned?.({
        handles, commentBody: body, quote, anchor: { prefix: anchor.prefix, suffix: anchor.suffix }, threadId: id,
      }));
    };

    const showComment = (threadId: string | null) => {
      if (composer) return;
      dismissedCommentRef.current = null;
      setActiveComment(current => current?.id === threadId ? current : threadId ? { id: threadId } : null);
    };

    const closeComment = () => {
      dismissedCommentRef.current = activeComment?.id ?? null;
      setActiveComment(null);
      renderedRef.current?.focus();
    };

    const startComment = () => {
      const editor = renderedRef.current;
      if (!editor) return;
      const place = editor.hold();
      const found = editor.getTextAnchor(place);
      if (!found) {
        editor.release(place);
        return;
      }
      setHasSelection(false);
      setActiveComment(null);
      setComposer({ place, ...found });
    };

    const closeComposer = () => {
      if (composer) renderedRef.current?.release(composer.place);
      setComposer(null);
      renderedRef.current?.focus();
    };

    const submitComment = (body: string) => {
      if (!composer) return;
      const thread: CommentThread = {
        id: newThreadId(),
        // The text can have changed while the comment was written.
        ...renderedRef.current?.getTextAnchor(composer.place) ?? { quote: composer.quote, anchor: composer.anchor },
        comments: [{ body, updatedAt: new Date().toISOString() }],
      };
      closeComposer();
      updateThreads([...currentThreads(), thread]);
      startMentioned(body, thread);
    };

    const changeThread = (id: string, change: (thread: CommentThread) => CommentThread) =>
      updateThreads(currentThreads().map(thread => thread.id === id ? change(thread) : thread));

    const replyTo = (thread: CommentThread, body: string) => {
      changeThread(thread.id, current => ({
        ...current, comments: [...current.comments, { body, updatedAt: new Date().toISOString() }],
      }));
      const current = currentThreads().find(({ id }) => id === thread.id);
      if (current) startMentioned(body, current);
    };

    // ── Mentions ───────────────────────────────────────────
    const mentionCandidates = useMemo(
      () => personas.map(({ handle, emoji, model }) => ({ handle, emoji, model })), [personas]);
    const mentionHandles = useMemo(
      () => props.onInlineMention ? personas.map(({ handle }) => handle) : [], [personas, props.onInlineMention]);
    const mentionMatches = mentionQuery && mentionHandles.length
      ? filterMentionCandidates(mentionCandidates, mentionQuery.query) : [];
    const mentionOpen = mentionMatches.length > 0 && !linkEditing;

    const applyMention = (handle: string) => {
      if (mentionQuery) renderedRef.current?.applyMention(handle, mentionQuery);
      setMentionQuery(null);
    };

    const handleEditorKey = (event: KeyboardEvent): boolean => {
      if (activeComment && eventMatchesAccelerator(event, 'CommandOrControl+Shift+M', navigator.platform)) {
        document.querySelector<HTMLElement>('.md-comment-popover .md-comment-input')?.focus();
        return true;
      }
      if (!mentionOpen) return false;
      if (event.key === 'ArrowDown') setMentionIndex(Math.min(mentionIndex + 1, mentionMatches.length - 1));
      else if (event.key === 'ArrowUp') setMentionIndex(Math.max(mentionIndex - 1, 0));
      else if (event.key === 'Enter' || event.key === 'Tab') applyMention(mentionMatches[mentionIndex].handle);
      else return false;
      return true;
    };

    // ── Keyboard ───────────────────────────────────────────
    /** Close what floats on top. Returns false when nothing does. */
    const dismiss = (): boolean => {
      if (mentionOpen) setMentionQuery(null);
      else if (composer) closeComposer();
      else if (activeComment) closeComment();
      else if (hasSelection) {
        setHasSelection(false);
        renderedRef.current?.focus();
      } else return false;
      return true;
    };

    const handleKeyDown = (event: React.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        // Escape also cancels text that an input method is composing.
        if (event.nativeEvent.isComposing || dismiss()) event.preventDefault();
      } else if (eventMatchesAccelerator(event.nativeEvent, 'CommandOrControl+S', navigator.platform)) {
        event.preventDefault();
        if (!readOnly) void openDocument.save();
      }
    };

    useImperativeHandle(ref, () => ({
      save: () => openDocument.save(),
      finish: async () => {
        if (await recorderRef.current?.finish() === false) {
          return { success: false, error: 'A recording isn’t saved yet. Try again, or discard it.' };
        }
        await Promise.race([
          Promise.allSettled(workRef.current),
          new Promise(resolve => setTimeout(resolve, FINISH_WAIT_MS)),
        ]);
        return openDocument.finish();
      },
      getContent: () => openDocument.content,
      getEditorMode: () => modeRef.current,
      toggleMode,
      setTheme,
      updatePresence: setPresence,
      updateAgentThreadStatuses: setAgentThreadStatuses,
      updateAgentInteractions: setAgentInteractions,
      updateDecorations: setDecorations,
      updateAgentUsers: setAgentUsers,
      updateFrontmatter: updateProperties,
      // An earlier version stays on screen when the current one changes.
      replaceContent: content => { if (!readOnly) openDocument.receive(content); },
      insertLink: (label, address) => activeEditor()?.insertLink(label, address),
      replaceSelection: markdown => activeEditor()?.insert(markdown),
      getSelectedText: () => activeEditor()?.getSelectedText() ?? '',
      focus: () => activeEditor()?.focus(),
    }));

    const namedPresence = useMemo(() => presence.map(person => ({
      ...person, name: `@${agentUsers.find(({ id }) => id === person.userId)?.username ?? 'agent'}`,
    })), [presence, agentUsers]);

    const fields = useMemo(() => tryParseFrontmatter(properties)?.frontmatter, [properties]);
    // Pages and other files have no use for the properties that make a canvas run.
    const showAllProperties = !/^__(?:page|file)__/.test(spaceId);
    const activeThread = threads.find(({ id }) => id === activeComment?.id);
    const threadStatus = agentThreadStatuses.find(({ threadId }) => threadId === activeThread?.id) ?? null;
    const unplacedThreads = threads.filter(({ id, resolvedAt }) => unplacedIds.includes(id) && !resolvedAt);
    const editor = renderedRef.current;

    return (
      <div
        ref={containerRef}
        className={`markdown-canvas-container${isDragging ? ' drag-over' : ''} md-theme-${theme}`}
        onKeyDown={handleKeyDown}
      >
        {mode === 'rendered' ? (
          <>
            {!fields && (
              <div className="frontmatter-parse-error" role="status">
                {PROPERTIES_PROBLEM}
              </div>
            )}
            {fields && hasDisplayableFrontmatter(fields) && (
              <FrontmatterEditor
                frontmatter={fields}
                agents={personas}
                showAll={showAllProperties}
                readOnly={readOnly}
                onChange={updateProperties}
              />
            )}
            <div className="markdown-editor-wrap">
              <MilkdownEditor
                ref={renderedRef}
                initialContent={startTextRef.current}
                readOnly={readOnly}
                theme={theme}
                onEdit={() => openDocument.edit()}
                onTitleEdit={emitTitle}
                decorations={decorations}
                presence={namedPresence}
                commentThreads={readOnly ? NONE : threads}
                commentAgentStatuses={agentThreadStatuses}
                activeCommentId={activeComment?.id ?? null}
                commentTrigger={commentTrigger}
                mentionHandles={mentionHandles}
                resolveImageSrc={resolveImageSrc}
                onDropFiles={(files, point) => track(addFiles(files, point))}
                onKeyDown={handleEditorKey}
                onCommentHover={showComment}
                onCommentActivate={id => { if (!id || id !== dismissedCommentRef.current) showComment(id); }}
                onUnplacedComments={ids => setUnplacedIds(current => String(current) === String(ids) ? current : ids)}
                onSelectionChange={setHasSelection}
                onMentionQuery={query => { setMentionQuery(query); setMentionIndex(0); }}
                onMentionStart={({ handle, text, position }) =>
                  afterSaving(() => host.current.onInlineMention?.(handle, text, position))}
                onLinkClick={url => void followLink(spaceId, url, notify)}
                onLinkEditingChange={setLinkEditing}
                onProblem={notify}
              />
              {unplacedThreads.length > 0 && (
                <UnplacedComments
                  threads={unplacedThreads}
                  onOpen={(id, anchor) => { dismissedCommentRef.current = null; setActiveComment({ id, anchor }); }}
                />
              )}
            </div>
            {editor && hasSelection && !readOnly && !composer && !linkEditing && (
              <SelectionToolbar
                anchor={editor.anchor(state => state.selection)}
                onFormat={mark => editor.toggleMark(mark)}
                onLink={() => editor.openLinkEditor()}
                onComment={startComment}
                onFork={props.onForkSelection && (() => {
                  setHasSelection(false);
                  props.onForkSelection?.(editor.getSelectedMarkdown());
                })}
                onExtract={props.onExtractToPage && (() => {
                  setHasSelection(false);
                  const place = editor.hold();
                  props.onExtractToPage?.(editor.getSelectedMarkdown(), markdown => {
                    activeEditor()?.insert(markdown, { place });
                    activeEditor()?.release(place);
                  });
                })}
              />
            )}
            {editor && composer && !linkEditing && (
              <CommentComposer
                anchor={editor.anchor(state => findPlace(state, composer.place))}
                quote={composer.quote}
                mentionCandidates={mentionCandidates}
                onSubmit={submitComment}
                onCancel={closeComposer}
              />
            )}
            {editor && activeThread && activeComment && !linkEditing && (
              <CommentPopover
                key={activeThread.id}
                thread={activeThread}
                anchor={activeComment.anchor ?? editor.anchor(state => commentRange(state, activeThread.id))}
                autoFocus={!!activeComment.anchor}
                draft={replyDraftsRef.current.get(activeThread.id) ?? ''}
                onDraftChange={draft => replyDraftsRef.current.set(activeThread.id, draft)}
                mentionCandidates={mentionCandidates}
                agentStatus={threadStatus}
                agentInteractions={agentInteractions.filter(({ agentId }) => agentId === threadStatus?.agentId)}
                onApprovalRespond={(requestId, approved) => {
                  if (threadStatus) void whimAPI.approveAgent(threadStatus.agentId, requestId, approved);
                }}
                onUserInputRespond={(requestId, answer, wasFreeform) => {
                  if (threadStatus) void whimAPI.respondToUserInput(threadStatus.agentId, requestId, answer, wasFreeform);
                }}
                onElicitationRespond={(requestId, action, content) => {
                  if (threadStatus) void whimAPI.respondToElicitation(threadStatus.agentId, requestId, action, content);
                }}
                onSandboxResolve={(agentId, requestId, decision) => {
                  void whimAPI.resolveSandboxBlock(agentId, requestId, decision);
                }}
                onReply={body => replyTo(activeThread, body)}
                onResolve={() => changeThread(activeThread.id, thread => ({
                  ...thread, resolvedAt: thread.resolvedAt ? undefined : new Date().toISOString(),
                }))}
                onDelete={() => {
                  updateThreads(currentThreads().filter(({ id }) => id !== activeThread.id));
                  closeComment();
                }}
                onClose={closeComment}
              />
            )}
            {editor && mentionQuery && mentionOpen && (
              <MentionPopup
                anchor={editor.anchor(() => ({ from: mentionQuery.from, to: mentionQuery.from }))}
                candidates={mentionMatches}
                activeIndex={mentionIndex}
                onSelect={applyMention}
                onHover={setMentionIndex}
              />
            )}
          </>
        ) : (
          <RawEditor
            ref={rawRef}
            initialContent={startTextRef.current}
            readOnly={readOnly}
            onEdit={() => {
              openDocument.edit();
              emitTitle(rawRef.current!.getMarkdown());
            }}
          />
        )}
        {!readOnly && (
          <VoiceRecorderButton
            ref={recorderRef}
            theme={theme}
            onStart={() => { clipPlaceRef.current = activeEditor()?.hold('Recording…'); }}
            onClip={addClip}
            onCancel={releaseClipPlace}
            onProblem={notify}
          />
        )}
        <div role="status">{(notice || saveProblem) && <div className="canvas-notice">{notice || saveProblem}</div>}</div>
        {showLinkPicker && <SpaceLinkPicker onSelect={linkSpace} onDismiss={closeLinkPicker} />}
      </div>
    );
  }
);
