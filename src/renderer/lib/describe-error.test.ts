import { describe, expect, it } from 'vitest';
import { describeError } from './describe-error';

const wording = { fallback: "whim couldn't save this canvas.", not_found: 'This space was deleted.' };

describe('describeError', () => {
  it.each([
    ['a code with its own wording here', 'not_found', 'This space was deleted.'],
    ['a code that means the same everywhere', 'no_workspace', 'Choose a workspace folder first.'],
    ['a code followed by detail', 'merge_stale: Disk changed; retry saving.', wording.fallback],
    ['a code nobody has worded', 'mkdir_failed', wording.fallback],
    ['raw system text', "ENOENT: no such file or directory, open '/a/b.md'", wording.fallback],
    ['a code inside a sentence', 'Internal: E_BAD_STATE at Session.send', wording.fallback],
    ['data inside a sentence', 'Model call failed: {"status":500}', wording.fallback],
    ['a stack trace', new Error('Cannot read x\n    at save (app.ts:1:2)'), wording.fallback],
    ['nothing at all', undefined, wording.fallback],
    ['a sentence meant for the user', 'Remote has new changes. Pull first, then push.', 'Remote has new changes. Pull first, then push.'],
    ['a sentence that starts with the app name', 'whim is offline right now.', 'whim is offline right now.'],
    ['a sentence wrapped by Electron', new Error("Error invoking remote method 'agent:abort': Error: Could not stop this agent."), 'Could not stop this agent.'],
  ])('words %s', (_kind, error, expected) => {
    expect(describeError(error, wording)).toBe(expected);
  });
});
