import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MARKDOWN_TITLE,
  deriveMarkdownTitle,
  ensureMarkdownH1Title,
  extractMarkdownTitleInfo,
} from './markdown-title';

describe('markdown title helpers', () => {
  it('extracts the first non-empty H1 after frontmatter', () => {
    const markdown = '---\nskills:\n  - demo\n---\n\n# Project Brief\n\nBody';

    expect(extractMarkdownTitleInfo(markdown)).toEqual({
      title: 'Project Brief',
      kind: 'h1',
      lineIndex: 1,
    });
    expect(deriveMarkdownTitle(markdown)).toBe('Project Brief');
  });

  it('normalizes whitespace and trailing heading markers', () => {
    expect(deriveMarkdownTitle('#   A    spaced title   ###\nBody')).toBe('A spaced title');
    expect(deriveMarkdownTitle('# Learning C#')).toBe('Learning C#');
  });

  it('uses the first non-empty plain line as a legacy fallback', () => {
    expect(extractMarkdownTitleInfo('\nLegacy title\nBody')).toEqual({
      title: 'Legacy title',
      kind: 'legacy-plain',
      lineIndex: 1,
    });
  });

  it('falls back for empty or comments-only documents', () => {
    expect(deriveMarkdownTitle('', 'Fallback')).toBe('Fallback');
    expect(deriveMarkdownTitle(':::whim-comments\n[]\n:::', 'Fallback')).toBe('Fallback');
    expect(deriveMarkdownTitle('', '')).toBe(DEFAULT_MARKDOWN_TITLE);
  });

  it('truncates derived display titles', () => {
    const title = 'A'.repeat(100);
    expect(deriveMarkdownTitle(`# ${title}`)).toBe(`${'A'.repeat(79)}…`);
  });

  it('leaves canonical H1 content unchanged', () => {
    const content = '# Existing\n\nBody';
    expect(ensureMarkdownH1Title(content)).toEqual({
      content,
      title: 'Existing',
      changed: false,
    });
  });

  it('promotes legacy first lines to canonical H1 content', () => {
    expect(ensureMarkdownH1Title('Legacy\n\nBody')).toEqual({
      content: '# Legacy\n\nBody',
      title: 'Legacy',
      changed: true,
    });
  });

  it.each([
    ['its first sentence', 'I keep thinking about the roadmap. We need to align with the Contoso team, finish the migration plan and get the audit done.',
      'I keep thinking about the roadmap'],
    ['the words that fit', 'we should talk about the migration plan and the security audit and everything else before the end of the month',
      'we should talk about the migration plan and the security audit and everything…'],
  ])('keeps dictated text below %s', (_what, text, title) => {
    expect(ensureMarkdownH1Title(text)).toMatchObject({ content: `# ${title}\n\n${text}`, title });
    expect(deriveMarkdownTitle(`# ${title}\n\n${text}`)).toBe(title);
  });

  it('counts what a line says, not the addresses in it', () => {
    const line = `Read [the report](https://example.com/${'long-'.repeat(20)}) by Friday`;
    expect(ensureMarkdownH1Title(line).content).toBe(`# ${line}`);
  });

  it.each([
    ['- milk\n- eggs', 'milk'],
    ['- [ ] **milk**\n- [x] eggs', '**milk**'],
    ['1. Open\n2. Close', 'Open'],
    ['> Be kind\n> always', 'Be kind'],
    ['| Name | Age |\n|---|---|\n| Ann | 5 |', 'Name Age'],
    ['```sh\n# Start\nrun()\n```', 'Start'],
    ['![A cat](uploads/cat.png)', 'A cat'],
  ])('puts the heading above a list, quote, table, code or picture: %j', (markdown, title) => {
    expect(ensureMarkdownH1Title(markdown).content).toBe(`# ${title}\n\n${markdown}`);
  });

  it.each([
    ['- buy milk', '# buy milk'],
    ['1. FC Köln tickets', '# 1. FC Köln tickets'],
    ['> ![A cat](cat.png)', '# ![A cat](cat.png)'],
    ['Read [this](https://x.y/a_b) **now**\n\nBody', '# Read [this](https://x.y/a_b) **now**\n\nBody'],
  ])('makes a single line the heading without losing anything: %j', (markdown, content) => {
    expect(ensureMarkdownH1Title(markdown).content).toBe(content);
  });

  it.each([
    ['# Read [this](https://x.y/a_b) **now**', 'Read this now'],
    ['# ~~Old~~ _new_ `npm run` ***plan***', 'Old new npm run plan'],
    ['# 2 \\* 3 and 4 * 5 * 6 in snake_case_name', '2 * 3 and 4 * 5 * 6 in snake_case_name'],
    ['# [[Page]] \\_and\\_ arr\\[0](x)', '[[Page]] _and_ arr[0](x)'],
  ])('shows a title as it reads: %j', (markdown, title) => {
    expect(deriveMarkdownTitle(markdown)).toBe(title);
  });

  it('is quick on very long lines', () => {
    const start = performance.now();
    for (const part of [' ', ' #', '*a ', '_a ', '`a ', '[', '![', '<a', '| ', '> ', '- ']) {
      deriveMarkdownTitle(`# a${part.repeat(20_000)}b`);
      deriveMarkdownTitle(`${part.repeat(20_000)}b`);
    }
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('seeds empty content with an H1 fallback', () => {
    expect(ensureMarkdownH1Title('', 'New Space')).toEqual({
      content: '# New Space\n',
      title: 'New Space',
      changed: true,
    });
  });
});
