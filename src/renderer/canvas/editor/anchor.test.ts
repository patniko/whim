import { Schema, type Node } from '@milkdown/kit/prose/model';
import { describe, expect, it } from 'vitest';
import { computeAnchor, flattenDoc, resolveThreadRange } from './anchor';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*' },
    rule: { group: 'block' },
    text: {},
  },
});
const { nodes } = schema;
/** One paragraph per line, with `---` for a horizontal rule. */
const doc = (...lines: string[]) => nodes.doc.create(null, lines.map(line =>
  line === '---' ? nodes.rule.create() : nodes.paragraph.create(null, line ? schema.text(line) : null)));
const text = (node: Node, range: { from: number; to: number } | null) => range && node.textBetween(range.from, range.to, '|');

describe('finding the text of a comment', () => {
  const before = doc('Send the plan to the team', 'Review the plan on Monday');
  const comment = computeAnchor(flattenDoc(before), { from: 10, to: 14 });

  it('tells the same words in different places apart', () => {
    expect(comment.quote).toBe('plan');
    const moved = doc('Review the plan on Monday', 'Send the plan to the team');
    expect(resolveThreadRange(flattenDoc(moved), comment)?.from).toBeGreaterThan(27);
  });

  it.each([
    ['Any plan works'],
    ['Send the  to the team', 'Review the plan on Monday'],
  ])('does not settle for the same word elsewhere once its own text is gone', (...lines) => {
    expect(resolveThreadRange(flattenDoc(doc(...lines)), comment)).toBeNull();
  });

  it('finds text that was rewritten between the same words', () => {
    const rewritten = doc('Send the full proposal to the team', 'Review the plan on Monday');
    expect(text(rewritten, resolveThreadRange(flattenDoc(rewritten), comment))).toBe('full proposal');
  });

  it('does not take in new paragraphs', () => {
    const atEnd = computeAnchor(flattenDoc(doc('Send the plan', 'Review it soon')), { from: 10, to: 14 });
    expect(resolveThreadRange(flattenDoc(doc('Send the ', 'Then wait', 'Review it soon')), atEnd)).toBeNull();
  });

  it('spans rules and empty paragraphs', () => {
    const divided = doc('One', '---', '', 'Two');
    const range = { from: 2, to: 10 };
    expect(resolveThreadRange(flattenDoc(divided), computeAnchor(flattenDoc(divided), range))).toMatchObject(range);
  });
});
