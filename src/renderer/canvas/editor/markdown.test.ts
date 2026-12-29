import { describe, expect, it } from 'vitest';
import { plainBrackets } from './markdown';

describe('writing square brackets', () => {
  const write = (text: string, after = '\n') => plainBrackets(text, after, label => label === 'docs');

  it('drops the backslash where no link can start', () => {
    expect(write('See \\[\\[Some Page]] and \\[!NOTE]')).toBe('See [[Some Page]] and [!NOTE]');
    expect(write('a\\[0] \\\\\\[b]')).toBe('a[0] \\\\[b]');
    expect(write('\\[a]\\[b](c)')).toBe('[a]\\[b](c)');
  });

  it('keeps it where the text would become a link, a footnote or a checkbox', () => {
    for (const text of ['\\[a](b)', '\\[a]: b', '\\[^1]', '\\[docs]', '\\[x] done', '\\[never closed']) {
      expect(write(text)).toBe(text);
    }
    expect(write('\\[a]', '(')).toBe('\\[a]');
  });
});
