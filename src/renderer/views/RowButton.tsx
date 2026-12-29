import React from 'react';

/** An icon button inside a row that does something when clicked itself. */
export function RowButton({ label, icon, className, pressed, onClick }: {
  label: string;
  icon: React.ReactNode;
  className: string;
  pressed?: boolean;
  onClick: () => void;
}): React.ReactElement {
  return (
    <button
      type="button"
      className={className}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={event => { event.stopPropagation(); onClick(); }}
    >
      {icon}
    </button>
  );
}
