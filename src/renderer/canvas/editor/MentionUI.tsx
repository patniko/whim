import React, { useEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPosition, type FloatingAnchor } from './floating';
import type { MentionCandidate } from './mentions';

/**
 * `@`-mention suggestion popup. The caret stays in the text, so its keyboard
 * handling is with whoever shows it.
 */
export function MentionPopup({
  anchor,
  candidates,
  activeIndex,
  onSelect,
  onHover,
}: {
  anchor: FloatingAnchor;
  candidates: MentionCandidate[];
  activeIndex: number;
  onSelect: (handle: string) => void;
  onHover: (index: number) => void;
}) {
  const id = useId();
  // Anchored just below the caret, flipped above + clamped to stay on screen.
  const { ref, style } = useAnchoredPosition(anchor, { placement: 'below', align: 'start', gap: 4, hideOutOfView: true });

  useEffect(() => {
    document.getElementById(`${id}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' });
    // A screen reader follows the text field, so that has to say which agent is active.
    const field = document.activeElement;
    field?.setAttribute('aria-controls', id);
    field?.setAttribute('aria-activedescendant', `${id}-${activeIndex}`);
    return () => {
      field?.removeAttribute('aria-controls');
      field?.removeAttribute('aria-activedescendant');
    };
  }, [id, activeIndex]);

  return createPortal(
    <div
      ref={ref}
      id={id}
      className="md-mention-popup"
      style={style}
      role="listbox"
      aria-label="Agents"
      onMouseDown={(e) => e.preventDefault()}
    >
      {candidates.map((c, i) => (
        <button
          key={c.handle}
          id={`${id}-${i}`}
          type="button"
          role="option"
          aria-selected={i === activeIndex}
          tabIndex={-1}
          className={`md-mention-item${i === activeIndex ? ' active' : ''}`}
          onMouseEnter={() => onHover(i)}
          onClick={() => onSelect(c.handle)}
        >
          <span className="md-mention-emoji" aria-hidden>{c.emoji || '🤖'}</span>
          <span className="md-mention-handle">@{c.handle}</span>
          {c.model && <span className="md-mention-model">{c.model}</span>}
        </button>
      ))}
    </div>,
    document.body,
  );
}
