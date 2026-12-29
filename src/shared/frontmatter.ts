import * as yaml from 'js-yaml';

export interface ParsedFrontmatter<T extends Record<string, unknown> = Record<string, unknown>> {
  frontmatter: T;
  body: string;
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

// Dates and similar scalars stay text, so writing them back doesn't change them.
const SCHEMA = yaml.CORE_SCHEMA;

export interface FrontmatterSplit {
  /** The block exactly as written, including its `---` lines. */
  block: string;
  yaml: string;
  body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Separate a leading YAML block from the Markdown below it, or return null.
 *
 * A document can also open with a horizontal rule, so the block only counts
 * when it holds a mapping. Broken YAML still counts if it starts with a key:
 * mistaking it for Markdown would let the editor rewrite it.
 */
export function splitFrontmatter(content: string): FrontmatterSplit | null {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return null;
  const text = match[1] ?? '';
  try {
    const value = yaml.load(text, { schema: SCHEMA });
    if (value !== undefined && value !== null && !isRecord(value)) return null;
  } catch {
    if (!/^[\w-]+[ \t]*:/.test(text)) return null;
  }
  return { block: match[0], yaml: text, body: content.slice(match[0].length) };
}

/**
 * Parse YAML frontmatter from a markdown string.
 * Returns null when the document has a frontmatter block that is invalid YAML.
 */
export function tryParseFrontmatter<T extends Record<string, unknown> = Record<string, unknown>>(
  content: string
): ParsedFrontmatter<T> | null {
  const split = splitFrontmatter(content);
  if (!split) return { frontmatter: {} as T, body: content };
  try {
    return { frontmatter: (yaml.load(split.yaml, { schema: SCHEMA }) ?? {}) as T, body: split.body };
  } catch {
    return null;
  }
}

/**
 * Parse YAML frontmatter from a markdown string.
 * Invalid YAML is treated as body content so callers can preserve the file.
 */
export function parseFrontmatter<T extends Record<string, unknown> = Record<string, unknown>>(
  content: string
): ParsedFrontmatter<T> {
  return tryParseFrontmatter<T>(content) ?? { frontmatter: {} as T, body: content };
}

/**
 * Serialize frontmatter + body back to a markdown string with YAML frontmatter block.
 * If frontmatter is empty, returns just the body.
 */
export function serializeFrontmatter<T extends Record<string, unknown>>(
  frontmatter: T,
  body: string
): string {
  const keys = Object.keys(frontmatter).filter(k => frontmatter[k] !== undefined && frontmatter[k] !== null);
  if (keys.length === 0) {
    return body;
  }

  const clean: Record<string, unknown> = {};
  for (const k of keys) {
    clean[k] = frontmatter[k];
  }

  const yamlStr = yaml.dump(clean, {
    schema: SCHEMA,
    lineWidth: -1,
    quotingType: "'",
    forceQuotes: false,
  }).trimEnd();

  return `---\n${yamlStr}\n---\n${body}`;
}

/**
 * Check whether a markdown string has a frontmatter block.
 */
export function hasFrontmatter(content: string): boolean {
  return splitFrontmatter(content) !== null;
}

/** Frontmatter keys managed by other UI (e.g. linked skill chips) — not shown in the editor. */
const MANAGED_FRONTMATTER_KEYS = new Set(['skills', 'skill_invocation']);

/**
 * Whether a frontmatter object has any content worth surfacing in the frontmatter editor.
 * Managed keys (e.g. linked `skills`) and empty values are ignored, so a space whose only
 * frontmatter is linked skills (or none at all) won't surface the editor.
 */
export function hasDisplayableFrontmatter(frontmatter: Record<string, unknown>): boolean {
  return Object.keys(frontmatter).some((key) => {
    if (MANAGED_FRONTMATTER_KEYS.has(key)) return false;
    const value = frontmatter[key];
    if (value === undefined || value === null) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    return true;
  });
}
