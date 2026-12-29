import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CornerDownLeft, Paperclip, Square, X } from 'lucide-react';
import type { ChatAttachment } from '../../shared/chat-types';
import type { WhimAPI } from '../../shared/whim-api';

declare const whimAPI: WhimAPI;

interface PromptBarProps {
  /** The conversation that half-typed text belongs to. */
  draftKey: string;
  /** Text a new conversation starts with. */
  initialText?: string;
  /** Resolves to false when the message wasn't taken. Its text and files then come back. */
  onSend: (message: string, attachments: ChatAttachment[]) => Promise<boolean>;
  /** Why nothing can be sent right now. Typing still works. */
  blocked?: string;
  placeholder: string;
  /** The worker is busy, so the send button stops it until there is something to send. */
  busy: boolean;
  onAbort?: () => void;
  onProblem: (message: string) => void;
  /** Settings shown in a row above the input. */
  toolbar?: React.ReactNode;
}

interface Draft {
  text: string;
  attachments: ChatAttachment[];
}

const MAX_ROWS = 6;
const EMPTY: Draft = { text: '', attachments: [] };

/** Half-typed messages outlive their chat: hiding the window closes it, and a failed send can come back after that. */
const drafts = new Map<string, Draft>();

function mergeAttachments(first: ChatAttachment[], second: ChatAttachment[]): ChatAttachment[] {
  return [...first, ...second.filter(file => !first.some(known => known.path === file.path))];
}

export function PromptBar({
  draftKey, initialText = '', onSend, blocked, placeholder, busy, onAbort, onProblem, toolbar,
}: PromptBarProps) {
  const [draft, setDraft] = useState<Draft>(() => {
    const saved = drafts.get(draftKey) ?? EMPTY;
    return saved.text.startsWith(initialText) ? saved : { ...saved, text: initialText + saved.text };
  });
  const [dragOver, setDragOver] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const key = useRef(draftKey);
  const latest = useRef(draft);

  const update = useCallback((change: (draft: Draft) => Draft) => {
    const next = change(latest.current);
    latest.current = next;
    if (next.text || next.attachments.length) drafts.set(key.current, next);
    else drafts.delete(key.current);
    setDraft(next);
  }, []);

  // A new chat's text belongs to its worker once there is one.
  useLayoutEffect(() => {
    if (key.current === draftKey) return;
    drafts.delete(key.current);
    key.current = draftKey;
    update(current => current);
  }, [draftKey, update]);

  useEffect(() => {
    const el = textarea.current;
    el?.focus({ preventScroll: true });
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);

  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = 'auto';
    const lineHeight = parseInt(getComputedStyle(el).lineHeight) || 20;
    el.style.height = `${Math.min(el.scrollHeight, lineHeight * MAX_ROWS)}px`;
  }, [draft.text]);

  const text = draft.text.trim();
  const canSend = !!text && !blocked;
  const showStop = busy && !!onAbort && (!text || !!blocked);
  const canAttach = !!whimAPI.getPathForFile;

  const submit = async () => {
    if (!canSend) return;
    const sent = { text, attachments: draft.attachments };
    update(() => EMPTY);
    if (await onSend(sent.text, sent.attachments)) return;
    const restore = (current: Draft): Draft => ({
      text: current.text ? `${sent.text}\n\n${current.text}` : sent.text,
      attachments: mergeAttachments(sent.attachments, current.attachments),
    });
    if (textarea.current) update(restore);
    else drafts.set(key.current, restore(drafts.get(key.current) ?? EMPTY));
  };

  const attach = (files: File[]) => {
    const found = files.flatMap((file): ChatAttachment[] => {
      const path = whimAPI.getPathForFile?.(file);
      return path ? [{ type: 'file', name: file.name, path }] : [];
    });
    if (found.length < files.length) onProblem('Only files saved on this computer can be attached.');
    if (found.length) update(current => ({ ...current, attachments: mergeAttachments(current.attachments, found) }));
  };

  const drop = (event: React.DragEvent) => {
    event.preventDefault();
    setDragOver(false);
    if (!canAttach) return;
    const files = [...event.dataTransfer.items].flatMap(item => {
      if (item.webkitGetAsEntry()?.isDirectory) {
        onProblem("Folders can't be attached. Add the files inside instead.");
        return [];
      }
      return item.getAsFile() ?? [];
    });
    if (files.length) attach(files);
  };

  return (
    <div
      className={`chat-prompt-bar${dragOver ? ' drag-over' : ''}`}
      onDragOver={event => {
        // Without this the window would open the dropped file instead of the chat.
        event.preventDefault();
        if (canAttach) setDragOver(true);
        else event.dataTransfer.dropEffect = 'none';
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={drop}
    >
      {draft.attachments.length > 0 && (
        <div className="chat-prompt-attachments">
          {draft.attachments.map(file => (
            <span key={file.path} className="chat-prompt-attachment" title={file.path}>
              <Paperclip size={11} aria-hidden /> <span className="chat-chip-name">{file.name}</span>
              <button
                type="button"
                className="chat-prompt-attachment-remove"
                aria-label={`Remove ${file.name}`}
                onClick={() => update(current => ({ ...current, attachments: current.attachments.filter(other => other !== file) }))}
              >
                <X size={11} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      )}
      {toolbar && <div className="chat-prompt-toolbar">{toolbar}</div>}
      {text && blocked && <div className="chat-prompt-note" role="status">{blocked}</div>}
      <div className="chat-prompt-input-wrap">
        <textarea
          ref={textarea}
          className="chat-prompt-input"
          aria-label="Message"
          value={draft.text}
          onChange={event => { const value = event.target.value; update(current => ({ ...current, text: value })); }}
          onKeyDown={event => {
            // While an input method is composing, Enter only accepts its suggestion.
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void submit();
          }}
          placeholder={placeholder}
          rows={1}
        />
        {canAttach && (
          <>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={event => {
                attach([...event.target.files ?? []]);
                event.target.value = '';
              }}
            />
            <button type="button" className="chat-prompt-attach-btn" onClick={() => fileInput.current?.click()} title="Attach files" aria-label="Attach files">
              <Paperclip size={15} aria-hidden />
            </button>
          </>
        )}
        {showStop ? (
          <button type="button" className="chat-prompt-send stop" onClick={onAbort} title="Stop" aria-label="Stop">
            <Square size={11} fill="currentColor" aria-hidden />
          </button>
        ) : (
          <button type="button" className="chat-prompt-send" onClick={() => void submit()} disabled={!canSend}
            title={blocked ?? 'Send (Enter)'} aria-label="Send">
            <CornerDownLeft size={15} aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}
