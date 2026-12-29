import { afterEach, describe, expect, it, vi } from 'vitest';
import { humanizeToolName, timeAgo } from './format';

afterEach(() => vi.useRealTimers());

describe('timeAgo', () => {
  it('formats recent and older times', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
    expect(timeAgo('2026-01-01T11:59:40Z')).toBe('just now');
    expect(timeAgo('2026-01-01T11:30:00Z')).toBe('30m ago');
    expect(timeAgo(Date.parse('2026-01-01T09:00:00Z'))).toBe('3h ago');
    expect(timeAgo('2025-12-30T12:00:00Z')).toBe('2d ago');
    expect(timeAgo('2025-06-15T12:00:00Z')).toMatch(/2025/);
    expect(timeAgo('')).toBe('');
  });
});

describe('humanizeToolName', () => {
  it('says what a tool call is about', () => {
    expect(humanizeToolName('bash', { command: 'ls -la' })).toBe('ls -la');
    expect(humanizeToolName('edit', { path: 'C:\\repo\\file.ts' })).toBe('Editing file.ts');
    expect(humanizeToolName('ask_user', { question: 'Which branch?' })).toBe('Asked: Which branch?');
    expect(humanizeToolName('some_new-tool')).toBe('Some New Tool');
  });
});
