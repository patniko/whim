import { codeBlockSchema, inlineCodeSchema } from '@milkdown/kit/preset/commonmark';

/**
 * Milkdown ends inline code after one typed character unless the mark is
 * inclusive. The Code button and its shortcut start code at an empty caret, so
 * what is typed next has to stay code until the mark is toggled off.
 */
export const inclusiveInlineCode = inlineCodeSchema.extendSchema((previous) => (ctx) => ({
  ...previous(ctx),
  inclusive: true,
}));

/** Keeps what follows the language of a code fence, such as a file name. Milkdown drops it. */
export const codeBlockWithMeta = codeBlockSchema.extendSchema((previous) => (ctx) => {
  const schema = previous(ctx);
  return {
    ...schema,
    attrs: { ...schema.attrs, meta: { default: null, validate: 'string|null' } },
    parseMarkdown: {
      match: schema.parseMarkdown.match,
      runner: (state, node, type) => {
        state.openNode(type, { language: node.lang ?? '', meta: node.meta ?? null });
        if (node.value) state.addText(node.value as string);
        state.closeNode();
      },
    },
    toMarkdown: {
      match: schema.toMarkdown.match,
      runner: (state, node) => {
        state.addNode('code', undefined, node.textContent, { lang: node.attrs.language, meta: node.attrs.meta });
      },
    },
  };
});
