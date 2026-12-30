import { describe, it, expect, vi } from 'vitest';
import {
  timeAgo,
  basename,
  dueInfo,
  humanizeToolName,
  describeApproval,
  workerPlace,
} from './list-utils';

describe('list-utils', () => {
  describe('timeAgo', () => {
    it('returns "just now" for very recent timestamps', () => {
      const now = new Date('2024-01-01T12:00:00Z');
      vi.setSystemTime(now);
      expect(timeAgo('2024-01-01T12:00:00Z')).toBe('just now');
      expect(timeAgo('2024-01-01T11:59:30Z')).toBe('just now');
      vi.useRealTimers();
    });

    it('returns minutes for sub-hour deltas', () => {
      const now = new Date('2024-01-01T12:00:00Z');
      vi.setSystemTime(now);
      expect(timeAgo('2024-01-01T11:55:00Z')).toBe('5m ago');
      expect(timeAgo('2024-01-01T11:01:00Z')).toBe('59m ago');
      vi.useRealTimers();
    });

    it('returns hours for sub-day deltas', () => {
      const now = new Date('2024-01-01T12:00:00Z');
      vi.setSystemTime(now);
      expect(timeAgo('2024-01-01T08:00:00Z')).toBe('4h ago');
      vi.useRealTimers();
    });

    it('returns days for multi-day deltas', () => {
      const now = new Date('2024-01-10T12:00:00Z');
      vi.setSystemTime(now);
      expect(timeAgo('2024-01-07T12:00:00Z')).toBe('3d ago');
      vi.useRealTimers();
    });
  });

  it('shows a due date whim could not place the way it was typed', () => {
    expect(dueInfo({ due_at: 'after the launch', due_at_utc: null })).toEqual({ label: 'after the launch', overdue: false });
    expect(dueInfo({ due_at: null, due_at_utc: null }).label).toBe('');
    expect(dueInfo({ due_at: 'Friday', due_at_utc: new Date().toISOString() }).label).toBe('today');
  });

  describe('basename', () => {
    it('returns last segment of a unix path', () => {
      expect(basename('/foo/bar/baz.txt')).toBe('baz.txt');
    });
    it('returns last segment of a windows path', () => {
      expect(basename('C:\\foo\\bar\\baz.txt')).toBe('baz.txt');
    });
    it('returns input when no separators', () => {
      expect(basename('plain')).toBe('plain');
    });
  });

  describe('humanizeToolName', () => {
    it('returns intent text for report_intent', () => {
      expect(humanizeToolName('report_intent', { intent: 'Doing something' })).toBe('Doing something');
    });

    it('truncates long bash commands', () => {
      const long = 'a'.repeat(100);
      const result = humanizeToolName('bash', { command: long });
      expect(result.length).toBeLessThanOrEqual(81); // 77 + '…'
      expect(result.endsWith('…')).toBe(true);
    });

    it('formats edit with filename', () => {
      expect(humanizeToolName('edit', { path: '/a/b/file.ts' })).toBe('Editing file.ts');
    });

    it('falls back to label map', () => {
      expect(humanizeToolName('grep')).toBe('Searching code');
    });

    it('falls back to titlecased name', () => {
      expect(humanizeToolName('my_custom_tool')).toBe('My Custom Tool');
    });
  });

  it('says what a worker wants, why, and exactly what it would run', () => {
    const request = { agentId: 'a', requestId: 'r', permissionKind: 'shell', intention: 'Clean the build', path: '/repo' };
    expect(describeApproval({ ...request, detail: 'rm -r build && npm ci' }))
      .toEqual({ label: 'Run a command', reason: 'Clean the build', detail: 'rm -r build && npm ci' });
    expect(describeApproval({ ...request, permissionKind: 'write' }).detail).toBe('/repo');
    expect(describeApproval({ ...request, permissionKind: 'extension-env-access' }).label)
      .toBe('Do something that needs your permission');
  });

  it.each([
    ['its space', 's1', 'Plan the offsite', 'Plan the offsite'],
    ['a page of its space', '__page__s1/Venue%20ideas', 'Plan the offsite', 'Plan the offsite › Venue ideas'],
    ['a space that was deleted', 's1', null, 'Deleted space'],
    ['no space', '__workspace__', null, 'Workspace'],
    ['a file', '__file__%2Fnotes%2Ftodo.md', null, 'todo.md'],
  ])('names where a worker is when that is %s', (_where, spaceId, spaceTitle, place) => {
    expect(workerPlace({ source: 'sdk', spaceId, spaceTitle })).toBe(place);
  });
});
