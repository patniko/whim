import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from '../../shared/chat-types';
import { ChatHistoryPaging, hasPendingInteraction, ROW_GAP, TranscriptLayout } from './transcript-layout';

interface Props {
  messages: ChatMessage[];
  historyPaging?: ChatHistoryPaging;
  children: (message: ChatMessage) => React.ReactNode;
}

/** Scrolling down to within this many pixels of the end counts as being back at the end. */
const FOLLOW_SLACK = 32;

const MeasuredRow = memo(function MeasuredRow({ message, index, count, top, measure, children }: {
  message: ChatMessage;
  index: number;
  count: number;
  top: number;
  measure: (id: string, height: number) => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const update = () => {
      const height = node.getBoundingClientRect().height;
      if (height > 0) measure(message.id, height + ROW_GAP);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [message.id, measure]);
  return (
    <div ref={ref} role="listitem" aria-posinset={index + 1} aria-setsize={count}
      data-message-id={message.id}
      style={{ position: 'absolute', top, left: 0, right: 0, display: 'flex', flexDirection: 'column' }}>
      {children}
    </div>
  );
});

/**
 * The scrolling transcript. It draws only the rows near the viewport, so it also decides where the reader is: either at
 * the end, where new output keeps them, or on a row that stays put however much changes around it.
 */
export function TranscriptWindow({ messages, historyPaging, children }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const measured = useRef(new Map<string, number>());
  const layoutRef = useRef<TranscriptLayout | null>(null);
  const previousMessages = useRef<ChatMessage[]>([]);
  const following = useRef(true);
  const anchor = useRef<{ id?: string; offset: number }>({ offset: 0 });
  /** The last position written here or seen. Anything else is the reader scrolling. */
  const knownTop = useRef(0);
  const [viewport, setViewport] = useState({ top: 0, height: 600 });
  const [, invalidate] = useState(0);
  const [focusedId, setFocusedId] = useState<string>();
  const scrollFrame = useRef<number | undefined>(undefined);

  const before = previousMessages.current;
  const layoutChanged = before !== messages &&
    (before.length !== messages.length || before.some((message, index) => message.id !== messages[index]?.id));
  if (!layoutRef.current || layoutChanged) {
    layoutRef.current = new TranscriptLayout(messages, measured.current);
    const retained = layoutRef.current.positions;
    for (const id of measured.current.keys()) if (!retained.has(id)) measured.current.delete(id);
  }
  // Sending a message always brings the reader to it.
  const last = messages[messages.length - 1];
  if (last?.type === 'user' && messages.length > before.length && last.id !== before[before.length - 1]?.id) {
    following.current = true;
  }
  previousMessages.current = messages;
  const layout = layoutRef.current;
  const pendingIndices = useMemo(() => {
    const indices: number[] = [];
    messages.forEach((message, index) => { if (hasPendingInteraction(message)) indices.push(index); });
    return indices;
  }, [messages]);

  const captureAnchor = (top: number) => {
    // Old unanswered prompts are loaded ahead of the history around them, so rows can still arrive below one. Hold on
    // to an ordinary row instead.
    const end = layout.indexAt(top + (container.current?.clientHeight || viewport.height));
    let index = layout.indexAt(top);
    while (index < end && hasPendingInteraction(messages[index])) index++;
    anchor.current = { id: layout.ids[index], offset: top - layout.offset(index) };
  };

  /** Moving up, by any amount and any means, stops following. Only reaching the end again resumes it. */
  const noteScroll = (node: HTMLDivElement) => {
    const moved = node.scrollTop - knownTop.current;
    if (Math.abs(moved) < 1) return;
    knownTop.current = node.scrollTop;
    const gap = layout.total - node.scrollTop - node.clientHeight;
    if (moved < 0 && gap > 1) following.current = false;
    else if (gap <= FOLLOW_SLACK) following.current = true;
    captureAnchor(node.scrollTop);
  };

  const measure = useCallback((id: string, height: number) => {
    if (layoutRef.current?.measure(id, height)) {
      measured.current.set(id, height);
      invalidate(version => version + 1);
    }
  }, []);

  useLayoutEffect(() => {
    const node = container.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      setViewport(previous => ({ ...previous, height: node.clientHeight || 600 }));
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      if (scrollFrame.current !== undefined) cancelAnimationFrame(scrollFrame.current);
    };
  }, []);

  // Runs after every render: new rows, older pages, and late image, font or tool-output measurements all land here.
  useLayoutEffect(() => {
    const node = container.current;
    if (!node || !list.current) return;
    // Rows measure themselves before this runs, so the list may already need to be taller than React drew it. Without
    // the new height the browser would cut the position below short.
    list.current.style.height = `${layout.total}px`;
    const end = Math.max(0, layout.total - node.clientHeight);
    const index = anchor.current.id ? layout.positions.get(anchor.current.id) : undefined;
    const target = following.current ? end
      : index === undefined ? node.scrollTop
      : Math.max(0, Math.min(end, layout.offset(index) + anchor.current.offset));
    if (Math.abs(node.scrollTop - target) >= 1) node.scrollTop = target;
    knownTop.current = node.scrollTop;
    // The anchor comes from the reader's own scrolling, never from the position just written: that one may be clamped.
    if (!following.current && index === undefined) captureAnchor(node.scrollTop);
    setViewport(previous => Math.abs(previous.top - node.scrollTop) < 1 ? previous : { ...previous, top: node.scrollTop });
  });

  const anchorIndex = anchor.current.id ? layout.positions.get(anchor.current.id) : undefined;
  const effectiveTop = following.current ? Math.max(0, layout.total - viewport.height)
    : anchorIndex === undefined ? viewport.top
    : layout.offset(anchorIndex) + anchor.current.offset;
  const range = layout.window(effectiveTop, viewport.height);
  const mounted = new Set<number>();
  for (let index = range.start; index < range.end; index++) mounted.add(index);
  // Never unmount an unanswered form or a focused control while it is being used.
  pendingIndices.forEach(index => mounted.add(index));
  const focusedIndex = focusedId ? layout.positions.get(focusedId) : undefined;
  if (focusedIndex !== undefined) mounted.add(focusedIndex);

  const wantsOlder = !!historyPaging?.hasOlder && !historyPaging.loading && !historyPaging.failed &&
    effectiveTop < Math.max(800, viewport.height * 1.5);
  const loadOlder = historyPaging?.loadOlder;
  useEffect(() => { if (wantsOlder) loadOlder?.(); }, [wantsOlder, loadOlder]);

  const above = pendingIndices.filter(index => layout.offset(index + 1) <= effectiveTop + ROW_GAP);
  const below = pendingIndices.filter(index => layout.offset(index) >= effectiveTop + viewport.height);
  const reveal = (index: number) => {
    const node = container.current;
    if (!node) return;
    node.scrollTop = Math.max(0, layout.offset(index) - 2 * ROW_GAP);
    noteScroll(node);
    setViewport(previous => ({ ...previous, top: node.scrollTop }));
    const row = [...node.querySelectorAll<HTMLElement>('[data-message-id]')]
      .find(candidate => candidate.dataset.messageId === messages[index].id);
    row?.querySelector<HTMLElement>('button, input, select, textarea')?.focus({ preventScroll: true });
  };
  const jump = (indices: number[], next: number, className: string, arrow: string) => indices.length > 0 && (
    <button type="button" className={`chat-float chat-float-prompt ${className}`} onClick={() => reveal(next)}>
      {arrow} {indices.length === 1 ? 'Answer needed' : `${indices.length} answers needed`}
    </button>
  );

  return (
    <div className="chat-transcript">
      <div className="chat-messages" ref={container} tabIndex={0} role="region" aria-label="Conversation"
        style={{ display: 'block', overflowAnchor: 'none', padding: 0 }}
        onFocusCapture={event => {
          const row = (event.target as HTMLElement).closest<HTMLElement>('[data-message-id]');
          setFocusedId(row?.dataset.messageId);
        }}
        onBlurCapture={event => {
          const row = (event.relatedTarget as HTMLElement | null)?.closest?.<HTMLElement>('[data-message-id]');
          setFocusedId(row?.dataset.messageId);
        }}
        onScroll={() => {
          const node = container.current!;
          noteScroll(node);
          if (scrollFrame.current === undefined) {
            scrollFrame.current = requestAnimationFrame(() => {
              scrollFrame.current = undefined;
              setViewport({ top: node.scrollTop, height: node.clientHeight || 600 });
            });
          }
        }}>
        <div ref={list} role="list" aria-label="Messages" style={{ position: 'relative', height: layout.total }}>
          {[...mounted].sort((a, b) => a - b).map(index => (
            <MeasuredRow key={messages[index].id} message={messages[index]} index={index}
              count={messages.length} top={layout.offset(index)} measure={measure}>
              {children(messages[index])}
            </MeasuredRow>
          ))}
        </div>
      </div>
      {historyPaging?.loading && <div className="chat-float chat-float-top" role="status">Loading messages…</div>}
      {historyPaging?.failed && (
        <div className="chat-float chat-float-top" role="alert">
          Couldn&apos;t load earlier messages.
          <button type="button" className="chat-link-btn" onClick={historyPaging.loadOlder}>Retry</button>
        </div>
      )}
      {!historyPaging?.loading && !historyPaging?.failed && jump(above, above[above.length - 1], 'chat-float-top', '↑')}
      {jump(below, below[0], 'chat-float-bottom', '↓')}
    </div>
  );
}
