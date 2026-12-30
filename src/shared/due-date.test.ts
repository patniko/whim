import { describe, expect, it } from 'vitest';
import { formatDue } from './due-date';

/** Local times, because "today" and "tomorrow" are about the user's calendar. */
const at = (day: number, hour: number) => new Date(2026, 5, day, hour);
const due = (day: number, hour: number, now: Date) => formatDue(at(day, hour).toISOString(), now);

describe('formatDue', () => {
  it('counts calendar days, not periods of 24 hours', () => {
    const morning = at(10, 9);
    expect(due(10, 17, morning)).toEqual({ label: 'today', overdue: false });
    expect(due(11, 17, morning).label).toBe('tomorrow');
    expect(due(11, 1, at(10, 23)).label).toBe('tomorrow');
    expect(due(13, 8, morning).label).toBe('in 3d');
  });

  it('marks what is late', () => {
    expect(due(10, 8, at(10, 9))).toEqual({ label: 'today', overdue: true });
    expect(due(9, 23, at(10, 1))).toEqual({ label: '1d overdue', overdue: true });
    expect(due(8, 9, at(10, 9))).toEqual({ label: '2d overdue', overdue: true });
  });

  it('names the date when it is more than a week away', () => {
    expect(due(25, 9, at(10, 9)).label).toMatch(/25/);
  });

  it('has no label for an unreadable date', () => {
    expect(formatDue('not a date')).toEqual({ label: '', overdue: false });
  });
});
