import { expect, it } from 'vitest';
import { followPosition } from './text-position';

/** The caret is written as `|`. */
const follow = (before: string, after: string): string => {
  const offset = before.indexOf('|');
  const at = followPosition(before.replace('|', ''), after, offset);
  return `${after.slice(0, at)}|${after.slice(at)}`;
};

it.each([
  ['above it', 'one\ntwo|', 'one more\ntwo', 'one more\ntwo|'],
  ['below it', 'one|\ntwo', 'one\ntwo more', 'one|\ntwo more'],
  ['on both sides', 'a\n\nmine|\n\nz', 'a1\n\nnew\n\nmine\n\nz1', 'a1\n\nnew\n\nmine|\n\nz1'],
  ['around one of several equal lines', 'a\n- x\n- |x\nz', 'a1\n- x\n- x\nz1', 'a1\n- x\n- |x\nz1'],
  ['to its own line', 'a\nmine|\nz', 'a\nyours\nz', 'a\nyours|\nz'],
  ['everywhere', 'a\nmine|\nz', 'something else', 'something else|'],
])('keeps the caret in its text when something changed %s', (_where, before, after, expected) => {
  expect(follow(before, after)).toBe(expected);
});
