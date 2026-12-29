import React, { useState, useRef, useLayoutEffect } from 'react';
import { Brain } from 'lucide-react';

interface ReasoningTileProps {
  content: string;
  isStreaming: boolean;
}

export function ReasoningTile({ content, isStreaming }: ReasoningTileProps) {
  const [collapsed, setCollapsed] = useState(false);
  const contentRef = useRef<HTMLPreElement>(null);
  // New text only pulls the box along while it is at its end, so scrolling back up in it works.
  const atEnd = useRef(true);

  useLayoutEffect(() => {
    const box = contentRef.current;
    if (isStreaming && !collapsed && box && atEnd.current) box.scrollTop = box.scrollHeight;
  }, [content, isStreaming, collapsed]);

  if (!content) return null;

  return (
    <div className="chat-reasoning-tile">
      <button
        type="button"
        className="chat-reasoning-header"
        onClick={() => setCollapsed(!collapsed)}
        aria-expanded={!collapsed}
      >
        <Brain className={`chat-reasoning-icon ${isStreaming ? 'pulse' : ''}`} size={14} aria-hidden />
        <span className="chat-reasoning-label">
          {isStreaming ? 'Thinking…' : 'Thought process'}
        </span>
        <span className={`chat-tool-chevron ${collapsed ? '' : 'expanded'}`} aria-hidden="true">▸</span>
      </button>

      {!collapsed && (
        <pre
          ref={contentRef}
          className="chat-reasoning-content"
          onScroll={event => {
            const box = event.currentTarget;
            atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 8;
          }}
        >
          {content}
          {isStreaming && <span className="chat-reasoning-cursor" aria-hidden="true">▍</span>}
        </pre>
      )}
    </div>
  );
}
