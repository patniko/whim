import React from 'react';
import type { LucideIcon } from 'lucide-react';

/** An icon button inside a row that does something when clicked itself. */
export function RowButton({ label, icon: Icon, tone, pressed, onClick }: {
  label: string;
  icon: LucideIcon;
  /** The colour while pressed, or for `danger` while pointed at. */
  tone?: 'danger' | 'warning' | 'success' | 'info';
  pressed?: boolean;
  onClick: () => void;
}): React.ReactElement {
  return (
    <button
      type="button"
      className={tone ? `row-action row-action--${tone}` : 'row-action'}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={event => { event.stopPropagation(); onClick(); }}
    >
      <Icon size={14} aria-hidden />
    </button>
  );
}
