/** Days from one local calendar date to another, whatever the time of day or daylight saving. */
function calendarDaysBetween(from: Date, to: Date): number {
  const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((day(to) - day(from)) / 86_400_000);
}

/** A short label for when something is due, such as "today" or "2d overdue". */
export function formatDue(dueAtUtc: string, now: Date = new Date()): { label: string; overdue: boolean } {
  const due = new Date(dueAtUtc);
  if (Number.isNaN(due.getTime())) return { label: '', overdue: false };
  const days = calendarDaysBetween(now, due);
  if (days < 0) return { label: `${-days}d overdue`, overdue: true };
  if (days === 0) return { label: 'today', overdue: due < now };
  if (days === 1) return { label: 'tomorrow', overdue: false };
  if (days <= 7) return { label: `in ${days}d`, overdue: false };
  return {
    label: due.toLocaleDateString(undefined, {
      weekday: 'short', month: 'short', day: 'numeric',
      ...(due.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    }),
    overdue: false,
  };
}
