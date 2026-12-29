import { editorViewCtx, preserveSourceCtx, remarkStringifyOptionsCtx, serializerCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import type { TextRange } from './anchor';

/**
 * Take back the backslash before a `[` that can't start a link. Milkdown escapes
 * every one, and `\[!NOTE]` or `\[\[Page]]` mean nothing to other apps.
 */
export function plainBrackets(text: string, after: string, isDefined: (label: string) => boolean): string {
  const open: number[] = [];
  const needless: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      if (text[++i] === '[') open.push(i - 1);
    } else if (text[i] === ']' && open.length) {
      const start = open.pop()!;
      const label = text.slice(start + 2, i);
      const startsLink = /^[([:]/.test(text[i + 1] ?? after) || isDefined(label);
      const startsOther = label.startsWith('^') || (start === 0 && /^[ x]$/i.test(label));
      if (!startsLink && !startsOther) needless.push(start);
    }
  }
  return needless.sort((a, b) => b - a).reduce((result, at) => result.slice(0, at) + result.slice(at + 1), text);
}

const normalizeLabel = (label: string) => label.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * How the document is written back. Blocks the user didn't touch keep the text
 * they were loaded with. This is about the ones that were edited or are new.
 */
export function configureMarkdown(ctx: Ctx, getSource: () => string): void {
  ctx.set(preserveSourceCtx, true);
  ctx.update(remarkStringifyOptionsCtx, options => {
    const writeText = options.handlers!.text!;
    const isDefined = (label: string) => [...getSource().matchAll(/^ {0,3}\[([^\]\n]+)\]:/gm)]
      .some(([, defined]) => normalizeLabel(defined) === normalizeLabel(label));
    return {
      ...options,
      bullet: '-' as const,
      rule: '-' as const,
      handlers: {
        ...options.handlers,
        text: (node, parent, state, info) => {
          const text = writeText(node, parent, state, info);
          return text.includes('\\[') ? plainBrackets(text, info.after, isDefined) : text;
        },
      },
    };
  });
}

/** Part of the document as Markdown. Part of a single line is just its text. */
export function rangeMarkdown(ctx: Ctx, { from, to }: TextRange): string {
  const { doc, schema } = ctx.get(editorViewCtx).state;
  const $from = doc.resolve(from);
  const isText = $from.sameParent(doc.resolve(to)) && $from.parent.inlineContent && !$from.parent.type.spec.code;
  const content = isText
    ? schema.nodes.paragraph.create(null, doc.slice(from, to).content)
    : doc.slice(from, to, true).content;
  return ctx.get(serializerCtx)(schema.topNodeType.create(null, content)).trim();
}
