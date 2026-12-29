import { inlineCodeSchema } from '@milkdown/kit/preset/commonmark';

/**
 * Milkdown ends inline code after one typed character unless the mark is
 * inclusive. The Code button and its shortcut start code at an empty caret, so
 * what is typed next has to stay code until the mark is toggled off.
 */
export const inclusiveInlineCode = inlineCodeSchema.extendSchema((previous) => (ctx) => ({
  ...previous(ctx),
  inclusive: true,
}));
