import { describe, it, expect } from 'vitest';
import { dayLabel } from './activity-rows';

describe('dayLabel', () => {
  const now = new Date(2026, 4, 20, 15);

  it('names the recent days instead of dating them', () => {
    expect(dayLabel('2026-05-20', now)).toBe('Today');
    expect(dayLabel('2026-05-19', now)).toBe('Yesterday');
  });

  it('dates anything older', () => {
    expect(dayLabel('2026-05-17', now)).toBe('Sun, May 17');
  });

  it('adds the year once the day is from another one', () => {
    expect(dayLabel('2025-11-03', now)).toContain('2025');
  });
});
