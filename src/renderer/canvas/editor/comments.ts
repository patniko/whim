export { joinComments, splitComments } from '../../../shared/canvas-document';

/** Extract @handles from a comment body that match the known mention roster. */
export function extractMentions(body: string, knownHandles: readonly string[]): string[] {
  if (!body) return [];
  const found = new Set<string>();
  const re = /(^|[^a-zA-Z0-9_])@([a-zA-Z0-9_-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const handle = m[2];
    if (knownHandles.includes(handle)) found.add(handle);
  }
  return [...found];
}

let threadCounter = 0;
/** Generate a stable-enough thread id. */
export function newThreadId(): string {
  threadCounter += 1;
  return `c-${Date.now().toString(36)}-${threadCounter.toString(36)}`;
}
