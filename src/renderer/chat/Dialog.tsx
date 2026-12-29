import React, { useEffect, useRef } from 'react';

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]';

interface DialogProps {
  label: string;
  className: string;
  onClose: () => void;
  children: React.ReactNode;
}

/** A panel over the chat. It takes focus, keeps Tab inside, and hands focus back to whatever opened it. */
export function Dialog({ label, className, onClose, children }: DialogProps) {
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    return () => opener?.focus();
  }, []);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      // Handled here, so the window behind doesn't close the whole chat as well.
      event.preventDefault();
      onClose();
    } else if (event.key === 'Tab') {
      const stops = [...panel.current!.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const from = event.shiftKey ? stops[0] : stops[stops.length - 1];
      const to = event.shiftKey ? stops[stops.length - 1] : stops[0];
      const outside = document.activeElement === panel.current && event.shiftKey;
      if (to && (document.activeElement === from || outside)) {
        event.preventDefault();
        to.focus();
      }
    }
  };

  return (
    <div className="chat-dialog">
      <div className="chat-dialog-backdrop" onClick={onClose} />
      <div ref={panel} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}
        className={`chat-dialog-panel ${className}`} onKeyDown={handleKeyDown}>
        {children}
      </div>
    </div>
  );
}
