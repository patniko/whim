import { describe, expect, it } from 'vitest';
import {
  editProperties, joinCanvasDocument, joinComments, mergeCanvasDocuments, splitCanvasDocument, splitComments, type CommentThread,
} from './canvas-document';
import { merge3 } from './text-merge';

const thread = (id: string, ...comments: string[]): CommentThread => ({
  id, quote: 'text', anchor: {}, comments: comments.map((body) => ({ body, updatedAt: `2026-01-01 ${body}` })),
});
const mergeText = async (base: string, ours: string, theirs: string) => merge3(base, ours, theirs).merged;
const merge = async (base: string, ours: string, theirs: string) =>
  splitCanvasDocument(await mergeCanvasDocuments(base, ours, theirs, mergeText));

describe('splitting a canvas document', () => {
  it('puts every part back exactly as written', () => {
    const text = joinComments('---\n# a comment\nversion: 1.10\nempty:\n---\n# Title\n\nBody', [thread('a', 'hi')]);
    const parts = splitCanvasDocument(text);
    expect(parts.properties).toBe('---\n# a comment\nversion: 1.10\nempty:\n---\n');
    expect(parts.body).toBe('# Title\n\nBody');
    expect(joinCanvasDocument(parts)).toBe(text);
  });

  it('leaves a comments block inside a code fence in the text', () => {
    const sample = `Example:\n\n\`\`\`md\n${joinComments('Body', [thread('sample')])}\`\`\``;
    expect(splitComments(sample)).toEqual({ body: sample, threads: [] });
    const real = splitComments(joinComments(sample, [thread('real')]));
    expect(real.body).toBe(sample);
    expect(real.threads.map(({ id }) => id)).toEqual(['real']);
  });

  it('leaves comments in a shape it does not know in the text', () => {
    for (const json of ['[null]', '[{"id":"a"}]', '[{"id":"a","quote":"x","comments":[null]}]']) {
      const content = `Body\n\n:::whim-comments\n${json}\n:::\n`;
      expect(splitComments(content)).toEqual({ body: content, threads: [] });
    }
  });

  it('keeps text added after the comments block', () => {
    const { body, threads } = splitComments(`${joinComments('Body', [thread('a')])}\nAdded by an agent.`);
    expect(body).toBe('Body\n\n\nAdded by an agent.');
    expect(threads).toHaveLength(1);
  });
});

describe('editing properties', () => {
  const block = [
    '---', '# Owned by the web team', "name: 'Old: name'", 'version: 1.10', 'date: 2026-01-05', 'empty:', '',
    'instructions: |', '  # Steps', '  Do it.', '  # Done', '# Tags for search', 'tags:', '- a', '- b', '---', '',
  ].join('\n');
  const values = {
    name: 'Old: name', version: 1.1, date: '2026-01-05', empty: null, instructions: '# Steps\nDo it.\n# Done\n', tags: ['a', 'b'],
  };

  it('rewrites only the properties that changed', () => {
    expect(editProperties(block, { ...values, name: 'New', instructions: 'Wait.' }))
      .toBe(block.replace("'Old: name'", 'New').replace('|\n  # Steps\n  Do it.\n  # Done', 'Wait.'));
    expect(editProperties(block, { ...values, tags: undefined })).toBe(block.replace('tags:\n- a\n- b\n', ''));
    expect(editProperties(block, { ...values, owner: 'me' })).toBe(block.replace('- b\n', '- b\nowner: me\n'));
    expect(editProperties(block, values)).toBe(block);
  });

  it('keeps Windows line endings', () => {
    expect(editProperties('---\r\na: 1\r\nb: 2\r\n---\r\n', { a: 'x\ny', b: 2 })).toBe('---\r\na: |-\r\n  x\r\n  y\r\nb: 2\r\n---\r\n');
  });

  it('adds a first property, removes the last, and rewrites a layout it cannot edit in place', () => {
    expect(editProperties('', { skills: ['a'] })).toBe('---\nskills:\n  - a\n---\n');
    expect(editProperties('---\na: 1\n---\n', {})).toBe('');
    expect(editProperties('---\n{ a: 1, b: 2 }\n---\n', { a: 1, b: 3 })).toBe('---\na: 1\nb: 3\n---\n');
  });

  it('leaves properties it cannot read alone', () => {
    expect(editProperties('---\ntitle: [unfinished\n---\n', { title: 'x' })).toBeNull();
  });
});

describe('merging canvas documents', () => {
  it('keeps edits to different paragraphs from both sides', async () => {
    const { body } = await merge('One\n\nTwo\n\nThree\n', 'One!\n\nTwo\n\nThree\n', 'One\n\nTwo\n\nThree?\n');
    expect(body).toBe('One!\n\nTwo\n\nThree?\n');
  });

  it('keeps a reply and an unsaved comment on the same thread', async () => {
    const base = joinComments('Body\n', [thread('a', 'question')]);
    const ours = joinComments('Body edited', [thread('a', 'question', 'one more thing'), thread('b', 'new')]);
    const theirs = joinComments('Body', [thread('a', 'question', '[bot] answer')]);
    const merged = await merge(base, ours, theirs);
    expect(merged.body).toBe('Body edited');
    expect(merged.threads.map(({ id, comments }) => [id, comments.map(({ body }) => body)])).toEqual([
      ['a', ['question', 'one more thing', '[bot] answer']],
      ['b', ['new']],
    ]);
  });

  it('does not duplicate text when the other side only added a thread', async () => {
    const merged = await merge('Body\n', 'Body edited\n', joinComments('Body', [thread('a', 'hi')]));
    expect(merged.body).toBe('Body edited');
    expect(merged.threads).toHaveLength(1);
  });

  it('respects a deleted thread unless the other side replied to it', async () => {
    const base = joinComments('Body', [thread('a', 'one'), thread('b', 'two')]);
    const theirs = joinComments('Body', [thread('a', 'one'), thread('b', 'two', 'reply')]);
    const { threads } = await merge(base, 'Body', theirs);
    expect(threads.map(({ id }) => id)).toEqual(['b']);
  });

  it('keeps a resolution made while the other side replied', async () => {
    const base = joinComments('Body', [thread('a', 'one')]);
    const ours = joinComments('Body', [{ ...thread('a', 'one'), resolvedAt: '2026-01-02' }]);
    const { threads } = await merge(base, ours, joinComments('Body', [thread('a', 'one', 'reply')]));
    expect(threads[0]).toMatchObject({ resolvedAt: '2026-01-02', comments: [{ body: 'one' }, { body: 'reply' }] });
  });

  it('merges properties by key instead of repeating them', async () => {
    const { properties } = await merge(
      '---\nowner: a\nstatus: draft\n---\nBody', '---\nowner: a\nstatus: final\n---\nBody', '---\nowner: b\nstatus: review\n---\nBody',
    );
    expect(properties).toBe('---\nowner: b\nstatus: final\n---\n');
  });

  it('keeps comments and formatting when both sides changed a property', async () => {
    const { properties } = await merge(
      '---\n# note\nversion: 1.10\na: 1\nb: 1\n---\n', '---\nversion: 1.10\na: 2\nb: 1\n---\n', '---\n# note\nversion: 1.10\na: 1\nb: 2\n---\n',
    );
    expect(properties).toBe('---\n# note\nversion: 1.10\na: 2\nb: 2\n---\n');
  });

  it('keeps the properties text as written when only the body changed', async () => {
    const block = '---\n# note\nversion: 1.10\n---\n';
    const { properties } = await merge(`${block}One\n\nTwo`, `${block}One!\n\nTwo`, `${block}One\n\nTwo!`);
    expect(properties).toBe(block);
  });
});
