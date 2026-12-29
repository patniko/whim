import { WebRemoteError } from './client';
import { DocumentError } from './open-document';

/**
 * What to tell the user when something failed: what didn't work, and why when
 * whim knows. Codes and raw errors go to the console.
 */
export function explain(error: unknown, whatFailed: string): string {
  console.warn('[web]', whatFailed, error);
  if (error instanceof DocumentError && error.message === 'not_found') {
    return `${whatFailed} It was deleted or moved.`;
  }
  if (error instanceof WebRemoteError && error.code !== 'request_failed') return `${whatFailed} ${error.message}`;
  return `${whatFailed} Try again.`;
}

/** The same for a command that answers with `{ error }`, which holds a sentence or a code. */
export function explainResult(error: string, whatFailed: string): string {
  if (/^[\w-]+(:|$)/.test(error)) {
    console.warn('[web]', whatFailed, error);
    return `${whatFailed} Try again.`;
  }
  return error;
}
