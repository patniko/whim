import { serializeFrontmatter, splitFrontmatter, tryParseFrontmatter } from './frontmatter';

/**
 * A canvas file holds up to three parts: YAML properties, the Markdown body,
 * and a block of comment threads. Only the body is edited as text. The other
 * two are split off, and put back exactly as they were unless they changed.
 */

/** Finds a span again by its quote and a little of the text around it. */
export interface TextAnchor {
  kind?: 'text' | 'code' | 'tableCell';
  prefix?: string;
  suffix?: string;
}

export interface Comment {
  body: string;
  updatedAt: string;
}

export interface CommentThread {
  id: string;
  quote: string;
  comments: Comment[];
  anchor: TextAnchor;
  resolvedAt?: string;
}

export interface CanvasDocument {
  /** The properties block as written, including its `---` lines, or `''`. */
  properties: string;
  body: string;
  threads: CommentThread[];
}

const COMMENTS_START = ':::whim-comments';
// The pre-Milkdown editor wrote `documint`. It is upgraded on the next save.
const COMMENTS_START_RE = /^:::(?:whim|documint)-comments[ \t]*$/;
const COMMENTS_END_RE = /^:::[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Agents can write these by hand, so check the parts the app relies on. */
function isThread(value: unknown): value is CommentThread {
  const thread = value as Partial<CommentThread> | null;
  return typeof thread?.id === 'string' && typeof thread.quote === 'string'
    && Array.isArray(thread.comments) && thread.comments.every((comment) => typeof comment?.body === 'string');
}

function parseThreads(json: string): CommentThread[] | null {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value) || !value.every(isThread)) return null;
    return value.map((thread) => ({ ...thread, anchor: thread.anchor ?? {} }));
  } catch {
    return null;
  }
}

/**
 * Separate the Markdown from its comments block. A block inside a code fence is
 * sample text, and one that doesn't parse stays in the body so nothing is lost.
 */
export function splitComments(content: string): { body: string; threads: CommentThread[] } {
  if (!content.includes('-comments')) return { body: content, threads: [] };

  const lines = content.split('\n');
  const text = (index: number) => lines[index].replace(/\r$/, '');
  const kept: string[] = [];
  let threads: CommentThread[] = [];
  let found = false;
  let fence: string | null = null;

  for (let index = 0; index < lines.length; index++) {
    const line = text(index);
    const marker = FENCE_RE.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (marker) {
      fence = marker[1];
    } else if (COMMENTS_START_RE.test(line)) {
      let end = index + 1;
      while (end < lines.length && !COMMENTS_END_RE.test(text(end))) end++;
      const parsed = end < lines.length ? parseThreads(lines.slice(index + 1, end).join('\n')) : null;
      if (parsed) {
        threads = mergeThreads([], threads, parsed);
        found = true;
        index = end;
        continue;
      }
    }
    kept.push(lines[index]);
  }

  return found ? { body: kept.join('\n').trimEnd(), threads } : { body: content, threads: [] };
}

/** Put the comments block back after the Markdown. */
export function joinComments(body: string, threads: readonly CommentThread[]): string {
  if (threads.length === 0) return body;
  const block = `\n\n${COMMENTS_START}\n${JSON.stringify(threads, null, 2)}\n:::\n`;
  return body.trimEnd() + (body.includes('\r\n') ? block.replace(/\n/g, '\r\n') : block);
}

export function splitCanvasDocument(content: string): CanvasDocument {
  const properties = splitFrontmatter(content);
  return { properties: properties?.block ?? '', ...splitComments(properties?.body ?? content) };
}

export function joinCanvasDocument({ properties, body, threads }: CanvasDocument): string {
  return properties + joinComments(body, threads);
}

/** The key a line of the properties block starts, or null for a comment or part of a value. */
function propertyKey(line: string): string | null {
  const match = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|(?!-(?:\s|$))([^\s#"'][^:]*?))[ \t]*:(?=\s|$)/.exec(line);
  return match && (match[1] ?? match[2]?.replace(/''/g, "'") ?? match[3]);
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Change a properties block to hold `next`, rewriting only the lines of the
 * properties that differ. Returns null when the block can't be read.
 */
export function editProperties(properties: string, next: Record<string, unknown>): string | null {
  const current = tryParseFrontmatter(properties)?.frontmatter;
  if (!current) return null;
  const text = splitFrontmatter(properties)?.yaml ?? '';
  if (!text.trim()) return serializeFrontmatter(next, '');

  const eol = properties.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const keys = [...new Set([...Object.keys(current), ...Object.keys(next)])];
  for (const key of keys.filter((key) => !sameValue(current[key], next[key]))) {
    const written = serializeFrontmatter({ [key]: next[key] }, '').split('\n').slice(1, -2);
    const start = lines.findIndex((line) => propertyKey(line) === key);
    if (start < 0) {
      lines.push(...written);
      continue;
    }
    let end = start + 1;
    while (end < lines.length && propertyKey(lines[end]) === null) end++;
    // Blank lines and comments above the next property belong to that one. An
    // indented `#` is part of a longer value.
    while (/^(?:#|\s*$)/.test(lines[end - 1])) end--;
    lines.splice(start, end - start, ...written);
  }
  if (!lines.some((line) => line.trim())) return '';

  const edited = properties.replace(text, () => lines.join(eol));
  // YAML can write a property in ways the lines above don't cover, so check.
  const result = tryParseFrontmatter(edited)?.frontmatter;
  return result && keys.every((key) => sameValue(result[key], next[key])) ? edited : serializeFrontmatter(next, '');
}

/** Three-way merge of plain text; the caller picks one that suits its thread. */
export type MergeText = (base: string, ours: string, theirs: string) => Promise<string>;

/** The side that changed, or ours when both did. */
function pick<T>(base: T, ours: T, theirs: T): T {
  return JSON.stringify(ours) === JSON.stringify(base) ? theirs : ours;
}

async function mergeProperties(base: string, ours: string, theirs: string, mergeText: MergeText): Promise<string> {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const [b, o, t] = [base, ours, theirs].map((block) => tryParseFrontmatter(block)?.frontmatter);
  // Merging lines could repeat a key, which makes the whole block unreadable.
  if (!b || !o || !t) return mergeText(base, ours, theirs);
  const merged = Object.fromEntries(
    [...new Set([...Object.keys(t), ...Object.keys(o)])].map((key) => [key, pick(b[key], o[key], t[key])]),
  );
  return editProperties(theirs, merged) ?? serializeFrontmatter(merged, '');
}

function mergeCommentList(base: Comment[], ours: Comment[], theirs: Comment[]): Comment[] {
  const key = ({ body, updatedAt }: Comment) => `${updatedAt}\n${body}`;
  const [inBase, inOurs, inTheirs] = [base, ours, theirs].map((list) => new Set(list.map(key)));
  const kept = ours.filter((comment) => !inBase.has(key(comment)) || inTheirs.has(key(comment)));
  const added = theirs.filter((comment) => !inBase.has(key(comment)) && !inOurs.has(key(comment)));
  return [...kept, ...added];
}

function mergeThreads(base: CommentThread[], ours: CommentThread[], theirs: CommentThread[]): CommentThread[] {
  const [inBase, inOurs, inTheirs] = [base, ours, theirs].map((list) => new Map(list.map((thread) => [thread.id, thread])));
  /** A thread only one side still has: deleted by the other, unless it changed since. */
  const survives = (thread: CommentThread) => JSON.stringify(inBase.get(thread.id)) !== JSON.stringify(thread);
  const merged = ours.flatMap((thread) => {
    const other = inTheirs.get(thread.id);
    if (!other) return survives(thread) ? [thread] : [];
    const before = inBase.get(thread.id) ?? { ...other, comments: [] };
    return [{
      ...pick({ ...before, comments: [] }, { ...thread, comments: [] }, { ...other, comments: [] }),
      comments: mergeCommentList(before.comments, thread.comments, other.comments),
    }];
  });
  return [...merged, ...theirs.filter((thread) => !inOurs.has(thread.id) && survives(thread))];
}

/**
 * Combine two edits that started from `base`. The body merges line by line, and
 * comment threads and properties item by item, so an agent's reply and an edit
 * the user hasn't saved yet both survive.
 */
export async function mergeCanvasDocuments(
  base: string, ours: string, theirs: string, mergeText: MergeText,
): Promise<string> {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const [b, o, t] = [base, ours, theirs].map(splitCanvasDocument);
  // Trailing blank lines come and go with the comments block; they aren't edits.
  const body = await mergeText(b.body.trimEnd(), o.body.trimEnd(), t.body.trimEnd());
  return joinCanvasDocument({
    properties: await mergeProperties(b.properties, o.properties, t.properties, mergeText),
    body: body + o.body.slice(o.body.trimEnd().length),
    threads: mergeThreads(b.threads, o.threads, t.threads),
  });
}
