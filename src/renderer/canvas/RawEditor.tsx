import React, { forwardRef, useImperativeHandle, useRef } from 'react';
import { linkTarget, markdownLink, nextPlace, type TextEditorHandle } from './text-editor';

// A textarea only knows `\n`, so the line endings of the file are put back on reading.
const toLines = (text: string) => text.replace(/\r\n?/g, '\n');

/** Where `offset` in `before` is in `after`, going by the text around the part that changed. */
function follow(before: string, after: string, offset: number): number {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start++;
  if (offset <= start) return offset;
  let kept = 0;
  while (kept < shorter - start && before[before.length - 1 - kept] === after[after.length - 1 - kept]) kept++;
  return Math.max(offset, before.length - kept) - before.length + after.length;
}

/** The whole file as text, properties and comments included. */
export const RawEditor = forwardRef<TextEditorHandle, {
  initialContent: string;
  readOnly: boolean;
  onEdit: () => void;
}>(function RawEditor({ initialContent, readOnly, onEdit }, ref) {
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef(toLines(initialContent));
  const lineEndRef = useRef(initialContent.includes('\r\n') ? '\r\n' : '\n');
  const placesRef = useRef(new Map<number, { offset: number; block: boolean }>());
  const composingRef = useRef(false);
  const onEditRef = useRef(onEdit);
  onEditRef.current = onEdit;
  /** The caret starts at the top, above the properties. */
  const caretPlacedRef = useRef(false);

  const noteText = (text: string) => {
    for (const place of placesRef.current.values()) place.offset = follow(textRef.current, text, place.offset);
    textRef.current = text;
  };
  const edited = () => {
    noteText(areaRef.current!.value);
    onEditRef.current();
  };

  useImperativeHandle(ref, () => {
    const area = () => areaRef.current!;
    const isPlaced = () => caretPlacedRef.current || area().selectionStart < area().selectionEnd;

    const insert: TextEditorHandle['insert'] = (markdown, { place, block } = {}) => {
      const { selectionStart, selectionEnd, value } = area();
      const held = place === undefined ? undefined : placesRef.current.get(place);
      const isCaret = place === undefined && isPlaced();
      let start = isCaret ? selectionStart : held?.offset ?? value.length;
      let end = isCaret ? selectionEnd : start;
      let text = markdown;
      if (block || (isCaret ? false : held?.block ?? true)) {
        // Below the paragraph it is in, with a blank line on either side.
        const next = value.indexOf('\n\n', start);
        start = next < 0 ? value.trimEnd().length : next;
        end = next < 0 ? value.length : next;
        text = `${start ? '\n\n' : ''}${markdown}${next < 0 ? '\n' : ''}`;
      }
      const focused = document.activeElement;
      area().focus();
      area().setSelectionRange(start, end);
      // This is the one way to change a textarea that its own undo knows about.
      if (!document.execCommand?.('insertText', false, text)) {
        area().setRangeText(text, start, end, 'end');
        edited();
      }
      if (place === undefined) return;
      if (held) held.offset = start + text.trimEnd().length;
      const { value: result } = area();
      area().setSelectionRange(follow(value, result, selectionStart), follow(value, result, selectionEnd));
      if (focused instanceof HTMLElement && focused !== area()) focused.focus();
    };

    return {
      getMarkdown: () => textRef.current.replace(/\n/g, lineEndRef.current),
      setMarkdown: markdown => {
        const text = toLines(markdown);
        lineEndRef.current = markdown.includes('\r\n') ? '\r\n' : '\n';
        const { selectionStart, selectionEnd, scrollTop, value } = area();
        area().value = text;
        area().setSelectionRange(follow(value, text, selectionStart), follow(value, text, selectionEnd));
        area().scrollTop = scrollTop;
        noteText(text);
      },
      isComposing: () => composingRef.current,
      getSelectedText: () => textRef.current.slice(area().selectionStart, area().selectionEnd),
      hold: () => {
        const place = nextPlace();
        const block = !isPlaced();
        placesRef.current.set(place, { offset: block ? textRef.current.length : area().selectionEnd, block });
        return place;
      },
      release: place => { placesRef.current.delete(place); },
      insert,
      insertLink: (label, address) => {
        const selected = textRef.current.slice(area().selectionStart, area().selectionEnd);
        insert(/^[^\n]*\S[^\n]*$/.test(selected) ? `[${selected}]${linkTarget(address)}` : markdownLink(label, address));
      },
      focus: () => area().focus(),
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <textarea
      ref={areaRef}
      className="canvas-raw-editor"
      aria-label="Markdown source"
      defaultValue={textRef.current}
      readOnly={readOnly}
      spellCheck={false}
      onChange={edited}
      onPointerDown={() => { caretPlacedRef.current = true; }}
      onKeyDown={event => { if (!event.metaKey && !event.ctrlKey) caretPlacedRef.current = true; }}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => { composingRef.current = false; }}
    />
  );
});
