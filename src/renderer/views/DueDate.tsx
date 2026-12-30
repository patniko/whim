import React from 'react';
import { Calendar } from 'lucide-react';
import type { SpaceSummary } from '../../shared/paging';
import { dueInfo } from './list-utils';

/**
 * A space's due date, typed the way the user would say it.
 *
 * `save` answers with what went wrong, and the field stays open so the user
 * can try other words.
 */
export function DueDateField({ space, save, close }: {
  space: SpaceSummary;
  save: (text: string) => Promise<string | null>;
  close: () => void;
}): React.ReactElement {
  const input = React.useRef<HTMLInputElement>(null);
  const [saving, setSaving] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);

  React.useEffect(() => input.current?.select(), []);

  const submit = async (): Promise<void> => {
    const text = input.current!.value.trim();
    if (text === (space.due_at ?? '')) return close();
    setSaving(true);
    setProblem(null);
    const failure = await save(text);
    if (failure === null) return close();
    setSaving(false);
    setProblem(failure);
    input.current?.focus();
  };

  return (
    <form
      className="due-editor"
      onClick={event => event.stopPropagation()}
      onSubmit={event => { event.preventDefault(); if (!saving) void submit(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
        }
      }}
    >
      <input
        ref={input}
        className="persona-form-input"
        type="text"
        autoFocus
        readOnly={saving}
        defaultValue={space.due_at ?? ''}
        placeholder="tomorrow, Friday, 12 Jan…"
        aria-label={`Due date for ${space.description || 'this space'}`}
        aria-invalid={problem !== null}
        aria-describedby={`due-hint-${space.id}`}
        onBlur={event => { if (!saving && event.target.value.trim() === (space.due_at ?? '')) close(); }}
      />
      <span id={`due-hint-${space.id}`} className={problem ? 'due-hint error' : 'due-hint'} role="status">
        {problem ?? (saving ? 'Saving…' : space.due_at ? 'Enter to save. Leave empty to remove it.' : 'Enter to save')}
      </span>
    </form>
  );
}

export function DueDateBadge({ space, edit }: { space: SpaceSummary; edit: () => void }): React.ReactElement | null {
  const { label, overdue } = dueInfo(space);
  if (!label) return null;
  return (
    <button
      type="button"
      className={overdue ? 'due-badge overdue' : 'due-badge'}
      title="Change the due date"
      onClick={event => { event.stopPropagation(); edit(); }}
    >
      <Calendar size={12} aria-hidden /> {label}
    </button>
  );
}
