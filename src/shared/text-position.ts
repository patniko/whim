/** Where `offset` in `before` is in `after`, going by the text around it that stayed the same. */
export function followPosition(before: string, after: string, offset: number): number {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start++;
  if (offset <= start) return offset;
  let kept = 0;
  while (kept < shorter - start && before[before.length - 1 - kept] === after[after.length - 1 - kept]) kept++;
  const end = after.length - kept;
  if (offset >= before.length - kept) return offset - before.length + after.length;

  // Something changed on both sides of it, but its own line is most likely still there.
  const lineStart = before.lastIndexOf('\n', offset - 1) + 1;
  const line = `\n${before.slice(lineStart, `${before}\n`.indexOf('\n', offset))}\n`;
  // With a line break in front, a line starts at the same place in these as in the texts.
  const [from, to] = [`\n${before}\n`, `\n${after}\n`];
  let found = -1;
  for (let at = from.indexOf(line); at !== -1 && at <= lineStart; at = from.indexOf(line, at + 1)) {
    found = to.indexOf(line, found + 1);
    if (found === -1) return end;
  }
  return found + offset - lineStart;
}
