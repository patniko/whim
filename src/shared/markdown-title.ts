import { parseFrontmatter, serializeFrontmatter } from './frontmatter';

export const DEFAULT_MARKDOWN_TITLE = 'Untitled';
export const MAX_SPACE_TITLE_LENGTH = 80;

/** `block` is what the first list, quote, table, code or picture says. */
export type MarkdownTitleKind = 'h1' | 'legacy-plain' | 'block';

export interface MarkdownTitleInfo {
  title: string;
  kind: MarkdownTitleKind;
  lineIndex: number;
}

/** Enough of a line for a title. These expressions take too long on all of a very long one. */
const MAX_LINE_LENGTH = 400;
const H1_RE = /^#\s+(.*)$/;
const FENCE_RE = /^(?:`{3}|~{3})/;
const RULE_RE = /^(?:[-*_]\s*){3,}$/;
const TABLE_PICTURE_OR_HTML_RE = /^(?:\||!\[|<[a-z!/])/i;
const LIST_OR_QUOTE_RE = /^(?:>|[-*+]\s|\d{1,9}[.)]\s)/;
const LINK_RE = /(?<!\\)!?\[(?<text>(?:\\.|[^\]\\])*)\]\((?:<[^>]*>|[^\s()]*)(?:\s+"[^"]*")?\)/g;
const FORMATTED_RES = [
  /(?<![\\`])(?<sign>`+)(?!`)(?<text>.+?)(?<!`)\k<sign>(?!`)/g,
  /(?<![\\*])(?<sign>\*{1,3})(?=[^\s*])(?<text>.*?[^\s\\*])\k<sign>(?!\*)/g,
  /(?<![\\~])~~(?=[^\s~])(?<text>.*?[^\s\\~])~~(?!~)/g,
  /(?<![\\\p{L}\p{N}_])(?<sign>_{1,3})(?=[^\s_])(?<text>.*?[^\s\\_])\k<sign>(?![\p{L}\p{N}_])/gu,
];

function normalizeTitle(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** What a line of a list, quote, table or code says, or the description of a picture. */
function blockWords(line: string): string {
  if (FENCE_RE.test(line) || RULE_RE.test(line)) return '';
  const text = line.replace(/^(?:>\s*|[-*+]\s+|\d{1,9}[.)]\s+|\[[ x]\]\s+|#+\s+)+/i, '');
  return normalizeTitle((text.startsWith('|') ? text.replace(/\|/g, ' ') : text)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, ''));
}

/** A line of Markdown as it reads, without the signs of links, formatting and backslashes. */
function plainText(line: string): string {
  let text = line.slice(0, MAX_LINE_LENGTH).replace(LINK_RE, '$<text>');
  // Formatting can be nested, as in `**_this_**`.
  for (let depth = 0; depth < 3; depth += 1) {
    for (const formatted of FORMATTED_RES) text = text.replace(formatted, '$<text>');
  }
  return normalizeTitle(text.replace(/\\([!-/:-@[-`{-~])/g, '$1'));
}

export function truncateMarkdownTitle(title: string, maxLength = MAX_SPACE_TITLE_LENGTH): string {
  if (title.length <= maxLength) return title;
  if (maxLength <= 1) return title.slice(0, maxLength);
  return `${title.slice(0, maxLength - 1)}…`;
}

/** A title for text that is too long to be one: the sentences that fit, or else the words. */
function shortTitle(text: string): string {
  const sentences = /^.{12,79}[.!?。！？](?=\s|$)/u.exec(text)?.[0];
  if (sentences) return sentences.replace(/[.。]$/, '');
  const words = text.slice(0, MAX_SPACE_TITLE_LENGTH).replace(/\s+\S*$/, '');
  return truncateMarkdownTitle(`${words}…`);
}

export function extractMarkdownTitleInfo(markdown: string): MarkdownTitleInfo | null {
  const { body } = parseFrontmatter(markdown);
  const lines = body.split(/\r?\n/);
  let isCode = false;
  let isBlock = false;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (trimmed === ':::whim-comments' || trimmed === ':::documint-comments') return null;

    const h1 = isCode ? null : trimmed.match(H1_RE);
    if (h1) {
      const title = normalizeTitle(h1[1].replace(/(?:^|\s)#+$/, ''));
      return title ? { title, kind: 'h1', lineIndex: i } : null;
    }

    const start = trimmed.slice(0, MAX_LINE_LENGTH);
    isCode ||= FENCE_RE.test(start);
    isBlock ||= isCode || RULE_RE.test(start) || TABLE_PICTURE_OR_HTML_RE.test(start)
      || (LIST_OR_QUOTE_RE.test(start) && lines.some((line, index) => index !== i && line.trim()));
    if (isBlock) {
      const title = blockWords(start);
      if (title) return { title, kind: 'block', lineIndex: i };
      continue;
    }

    // A single point or quote is a title. A number in front can be part of what it says.
    const legacyTitle = normalizeTitle(trimmed.replace(/^(?:#+\s*|(?:>\s*|[-*+]\s+|\[[ x]\]\s+)+)/i, ''));
    return legacyTitle ? { title: legacyTitle, kind: 'legacy-plain', lineIndex: i } : null;
  }

  return null;
}

export function deriveMarkdownTitle(
  markdown: string,
  fallback = DEFAULT_MARKDOWN_TITLE,
  maxLength = MAX_SPACE_TITLE_LENGTH,
): string {
  const found = plainText(extractMarkdownTitleInfo(markdown)?.title ?? '');
  return truncateMarkdownTitle(found || normalizeTitle(fallback) || DEFAULT_MARKDOWN_TITLE, maxLength);
}

export function formatMarkdownH1(title: string): string {
  const normalized = normalizeTitle(title) || DEFAULT_MARKDOWN_TITLE;
  return `# ${normalized}`;
}

export function ensureMarkdownH1Title(
  markdown: string,
  fallback = DEFAULT_MARKDOWN_TITLE,
): { content: string; title: string; changed: boolean } {
  const parsed = parseFrontmatter(markdown);
  const lines = parsed.body.split(/\r?\n/);
  const existing = extractMarkdownTitleInfo(markdown);
  // Dictated text is one long line. It stays below its title.
  const line = existing?.kind === 'legacy-plain' ? plainText(existing.title) : '';
  const isText = line.length > MAX_SPACE_TITLE_LENGTH;
  const title = isText ? shortTitle(line) : existing?.title || normalizeTitle(fallback) || DEFAULT_MARKDOWN_TITLE;

  if (existing?.kind === 'h1') {
    return { content: markdown, title, changed: false };
  }

  const h1 = formatMarkdownH1(title);
  let body: string;
  let changed = true;

  if (existing?.kind === 'legacy-plain' && !isText) {
    lines[existing.lineIndex] = h1;
    body = lines.join('\n');
  } else if (parsed.body.trim().length === 0) {
    body = `${h1}\n`;
  } else {
    body = `${h1}\n\n${parsed.body}`;
  }

  const content = Object.keys(parsed.frontmatter).length > 0
    ? serializeFrontmatter(parsed.frontmatter, body)
    : body;

  if (content === markdown) changed = false;
  return { content, title, changed };
}
