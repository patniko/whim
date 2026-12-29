import { describe, expect, it, vi } from 'vitest';
import type { CanvasSaveResult } from '../../shared/ipc-contract';
import { joinCanvasDocument, mergeCanvasDocuments, splitCanvasDocument } from '../../shared/canvas-document';
import { merge3 } from '../../shared/text-merge';
import { OpenDocument } from './open-document';

const thread = { id: 't1', quote: 'milk', comments: [{ body: 'Oat?', updatedAt: '2026-01-01T00:00:00Z' }], anchor: {} };
const file = (body: string) => joinCanvasDocument({ properties: '---\nskills: [a]\n---\n', body, threads: [thread] });

/**
 * whim's side of the contract: one file, a three-way merge when it moved on, and
 * a numbered announcement after every write, whoever made it.
 */
class Whim {
  seq = 100;
  announced: Array<[stored: string, seq: number]> = [];
  writes: string[] = [];
  released = 0;
  constructor(public stored: string) {}

  /** An edit by an agent or another window. */
  change(stored: string): [string, number] {
    this.stored = stored;
    this.announced.push([stored, ++this.seq]);
    return this.announced.at(-1)!;
  }

  answer = async (channel: string, _id: string, content?: string | null, base?: string): Promise<any> => {
    if (channel === 'canvas:read') return { content: this.stored };
    if (content === null) { this.released++; return { success: true }; }
    this.writes.push(content!);
    const merged = this.stored === base ? content!
      : await mergeCanvasDocuments(base!, content!, this.stored, async (b, o, t) => merge3(b, o, t).merged);
    this.change(merged);
    return { success: true, ...(merged === content ? {} : { content: merged }) } satisfies CanvasSaveResult;
  };

  invokeAt = vi.fn(async (...args: [string, string, any?, any?]) => ({ result: await this.answer(...args), seq: this.seq }));
  invoke = vi.fn(async (...args: [string, string, any?, any?]) => (await this.invokeAt(...args)).result);
}

async function open(whim: Whim) {
  const onChange = vi.fn();
  return { doc: await OpenDocument.open(whim as never, 'space-1', onChange), onChange };
}

describe('OpenDocument', () => {
  it('shows only the Markdown, and stores comments and properties unchanged', async () => {
    const whim = new Whim(file('# List\n\nmilk'));
    const { doc } = await open(whim);
    expect(doc.body).toBe('# List\n\nmilk');

    doc.edit('# List\n\nmilk\neggs\n');
    await doc.save();
    expect(whim.stored).toBe(file('# List\n\nmilk\neggs'));
    // The blank line being typed stays in the text box.
    expect(doc.body).toBe('# List\n\nmilk\neggs\n');
    expect(doc.unsaved).toBe(false);
  });

  // Reading on the phone used to put its old text back over newer edits.
  it('writes nothing when nothing changed', async () => {
    const whim = new Whim(':::whim-comments\n[]\n:::\nmilk');
    const { doc } = await open(whim);
    whim.change('edited on the desktop');
    doc.edit('milk!');
    doc.edit(doc.body.slice(0, -1));
    expect(doc.unsaved).toBe(false);
    await doc.save();
    doc.release();
    expect(whim.writes).toEqual([]);
    expect(whim.released).toBe(1);
    expect(whim.stored).toBe('edited on the desktop');
  });

  it('keeps edits made in both places at the same time', async () => {
    const whim = new Whim('one\ntwo\nthree');
    const { doc } = await open(whim);
    whim.change('ONE\ntwo\nthree');
    doc.edit('one\ntwo\nTHREE');
    await doc.save();
    expect(whim.stored).toBe('ONE\ntwo\nTHREE');
  });

  it('takes over an update, and merges it when there are unsaved edits', async () => {
    const whim = new Whim('one\ntwo\nthree');
    const { doc } = await open(whim);
    await doc.receive(...whim.change('ONE\ntwo\nthree'));
    expect([doc.body, doc.unsaved]).toEqual(['ONE\ntwo\nthree', false]);

    doc.edit('ONE\ntwo\nTHREE');
    await doc.receive(...whim.change('ONE\n2\nthree'));
    expect([doc.body, doc.unsaved]).toEqual(['ONE\n2\nTHREE', true]);
  });

  it('never shows old text again while someone is typing during saves', async () => {
    const whim = new Whim('one\ntwo\nthree');
    const { doc, onChange } = await open(whim);
    const shown: string[] = [];
    onChange.mockImplementation(() => shown.push(doc.body));

    // Typing goes on while the first save is under way, so a second follows it.
    whim.invokeAt.mockImplementationOnce(async (...args) => {
      whim.change('one\n2\nthree');
      const result = await whim.answer(...args);
      doc.edit('one!\ntwo\nthree!');
      return { result, seq: whim.seq };
    });
    doc.edit('one!\ntwo\nthree');
    await doc.save();
    expect(whim.stored).toBe('one!\n2\nthree!');

    // Every announcement, including those of our own saves, arrives late.
    expect(whim.announced).toHaveLength(3);
    for (const announcement of whim.announced) await doc.receive(...announcement);
    expect(shown).toEqual(['one!\ntwo\nthree', 'one!\ntwo\nthree!', 'one!\n2\nthree!']);
    expect(doc.unsaved).toBe(false);
  });

  it('waits with an update until its own save is done', async () => {
    const whim = new Whim('one\ntwo');
    const { doc } = await open(whim);
    let finish!: () => void;
    whim.invokeAt.mockImplementationOnce(async (...args) => {
      const result = await whim.answer(...args);
      const seq = whim.seq;
      await new Promise<void>((resolve) => { finish = resolve; });
      return { result, seq };
    });
    doc.edit('ONE\ntwo');
    const saving = doc.save();
    await vi.waitFor(() => expect(finish).toBeDefined());
    const received = doc.receive(...whim.change('ONE\nTWO'));
    await Promise.resolve();
    expect(doc.body).toBe('ONE\ntwo');
    finish();
    await Promise.all([saving, received]);
    expect([doc.body, doc.unsaved]).toEqual(['ONE\nTWO', false]);
  });

  it('keeps the text when it cannot be stored, and stores it on the next try', async () => {
    const whim = new Whim('old');
    const { doc } = await open(whim);
    doc.edit('new');
    whim.invokeAt.mockResolvedValueOnce({ result: { success: false, error: 'merge_busy' }, seq: 0 });
    await expect(doc.save()).rejects.toThrow('merge_busy');
    expect([doc.body, doc.unsaved]).toEqual(['new', true]);
    await doc.save();
    expect(whim.stored).toBe('new');
  });

  it('stores nothing more once it is released', async () => {
    const whim = new Whim('old');
    const { doc } = await open(whim);
    whim.invokeAt.mockImplementationOnce(async (...args) => {
      const result = await whim.answer(...args);
      doc.edit('typed while saving');
      doc.release();
      return { result, seq: whim.seq };
    });
    doc.edit('sent already');
    await doc.save();
    expect(whim.writes).toEqual(['sent already']);
  });

  it('catches up after missed updates', async () => {
    const whim = new Whim('old');
    const { doc } = await open(whim);
    whim.change(file('new'));
    await doc.refresh();
    expect(doc.body).toBe('new');
    expect(splitCanvasDocument(whim.stored).threads).toHaveLength(1);
  });
});
