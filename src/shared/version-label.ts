import type { CanvasCommit } from './ipc-contract';

/** When a version was saved, in the reader's own way of writing dates. */
export function versionDate({ date }: Pick<CanvasCommit, 'date'>): string {
  return new Date(date).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** What there is to say about a version besides its time. whim's own commit messages are for Git. */
export function versionNote({ message }: Pick<CanvasCommit, 'message'>): string {
  if (message.startsWith('space: restore')) return 'restored from an earlier version';
  if (message.startsWith('space: merge')) return 'combined with another computer';
  return message.startsWith('space: ') ? '' : message;
}
