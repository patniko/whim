import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { joinComments, mergeCanvasDocuments, splitCanvasDocument } from '../../shared/canvas-document';
import type { CanvasSaveResult } from '../../shared/ipc-contract';
import { merge3 } from '../../shared/text-merge';
import { OpenDocument } from './open-document';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A document on screen, typed into by assigning `screen`. */
function openDocument(content: string, write: (content: string, base: string) => Promise<CanvasSaveResult>) {
  const editor = {
    screen: content, composing: false, status: '', problem: '', dirty: false,
    read: vi.fn(() => editor.screen),
    isComposing: vi.fn(() => editor.composing),
    write: vi.fn(write),
    onDirtyChange: vi.fn((dirty: boolean) => { editor.dirty = dirty; }),
  };
  const document = new OpenDocument(content, {
    read: editor.read,
    show: text => { editor.screen = text; },
    isComposing: editor.isComposing,
    write: editor.write,
    onDirtyChange: editor.onDirtyChange,
    onStatus: status => { editor.status = status; },
    onProblem: problem => { editor.problem = problem; },
  });
  const type = (text: string) => {
    editor.screen = text;
    document.edit();
  };
  return { document, editor, type };
}

const saved = async (): Promise<CanvasSaveResult> => ({ success: true });
const failed = async (): Promise<CanvasSaveResult> => ({ success: false, error: 'write_failed' });
const fail = () => { throw new Error('Expected by this test'); };

describe('an open document', () => {
  it('writes only when the text was changed, with the text it started from', async () => {
    const { document, editor, type } = openDocument('one', saved);
    expect(await document.finish()).toEqual({ success: true });
    type('one!');
    type('one');
    await document.finish();
    expect(editor.write).not.toHaveBeenCalled();

    type('two');
    await vi.advanceTimersByTimeAsync(2000);
    type('three');
    await document.finish();
    expect(editor.write.mock.calls).toEqual([['two', 'one'], ['three', 'two']]);
    expect(editor.dirty).toBe(false);
  });

  it('keeps what was typed during a save when the reply has merged text', async () => {
    let reply!: (result: CanvasSaveResult) => void;
    const { document, editor, type } = openDocument('a\n\nb', () => new Promise(resolve => { reply = resolve; }));
    type('a1\n\nb');
    const saving = document.save();
    await vi.advanceTimersByTimeAsync(0);
    type('a12\n\nb');
    reply({ success: true, content: 'a1\n\nb by agent' });
    await saving;
    expect(editor.screen).toBe('a12\n\nb by agent');
    void document.save();
    await vi.advanceTimersByTimeAsync(0);
    expect(editor.write).toHaveBeenLastCalledWith('a12\n\nb by agent', 'a1\n\nb by agent');
  });

  it('says that and why a save failed, and tries again', async () => {
    const { document, editor, type } = openDocument('a', saved);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    editor.write.mockRejectedValueOnce(new Error('disconnected'));
    editor.write.mockResolvedValueOnce({ success: false, error: 'Your disk is full.' });
    type('b');
    expect(await document.save()).toEqual({ success: false, error: 'Couldn’t save. Trying again soon…' });
    expect(editor).toMatchObject({ dirty: true, status: 'Couldn’t save. Trying again soon…', problem: '' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(editor).toMatchObject({ dirty: true, status: 'Couldn’t save. Trying again soon…', problem: 'Your disk is full.' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(editor).toMatchObject({ dirty: false, status: 'Saved ✓', problem: '' });
  });

  it.each([['works', saved], ['fails', failed]])('saves every ten seconds while someone types without a pause, when that %s', async (_name, write) => {
    const { editor, type } = openDocument('', write);
    for (let seconds = 1; seconds <= 25; seconds++) {
      type('x'.repeat(seconds));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(editor.write.mock.calls.map(([text]) => text.length)).toEqual([10, 20]);
  });

  it.each(['read', 'isComposing'] as const)('still saves after %s failed for an outside change', async method => {
    const { document, editor, type } = openDocument('a', saved);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    type('b');
    editor[method].mockImplementationOnce(fail);
    document.receive('c');
    await vi.advanceTimersByTimeAsync(0);
    expect(editor.write).not.toHaveBeenCalled();
    expect(await document.save()).toEqual({ success: true });
    expect(editor.write).toHaveBeenCalledWith('b', 'a');
  });

  it('saves and tries again even when the host cannot show the state', async () => {
    const { document, editor, type } = openDocument('a', saved);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    editor.onDirtyChange.mockImplementation(fail);
    editor.write.mockImplementationOnce(failed);
    type('b');
    await vi.advanceTimersByTimeAsync(2000);
    expect(editor.write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(editor.write).toHaveBeenCalledTimes(2);
    expect(await document.finish()).toEqual({ success: true });
  });

  it('is saved again when an outside change arrives after an edit was undone', async () => {
    const { document, editor, type } = openDocument('a', saved);
    type('b');
    type('a');
    document.receive('c');
    await vi.advanceTimersByTimeAsync(5000);
    expect(editor).toMatchObject({ screen: 'c', dirty: false, status: 'Saved ✓' });
    expect(editor.write).not.toHaveBeenCalled();
  });

  it('waits with outside changes until composed text is finished', async () => {
    const { document, editor } = openDocument('a', saved);
    editor.composing = true;
    document.receive('b');
    await vi.advanceTimersByTimeAsync(1000);
    expect(editor.screen).toBe('a');
    editor.composing = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(editor.screen).toBe('b');
  });

  it('writes nothing once it is closed', async () => {
    const { document, editor, type } = openDocument('a', saved);
    type('b');
    document.receive('c');
    document.close();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(editor.write).not.toHaveBeenCalled();
  });
});

/**
 * Two windows and an agent change one file, with slow and failing saves. Edits
 * go to a line of their own, so each has to be in the file exactly once.
 */
describe('several editors of one file', () => {
  it.each([
    ['in order with announcements, as on the desktop', true],
    ['ahead of announcements, as in a browser', false],
  ])('never lose or repeat an edit when replies arrive %s', async (_name, ordered) => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const later = <T,>(ms: number, value: T) => new Promise<T>(resolve => { setTimeout(() => resolve(value), ms); });

    for (let round = 0; round < 60; round++) {
      const thread = { id: 't', quote: 'x', anchor: {}, comments: [{ body: 'q', updatedAt: '0' }] };
      let file = joinComments('A:\n\nB:\n\nagent:', [thread]);
      let turn: Promise<unknown> = Promise.resolve();
      const announce = (text: string) => windows.forEach(window => {
        window.lastEvent = Math.max(window.lastEvent, Date.now() + random(200));
        setTimeout(() => window.document.receive(text), window.lastEvent - Date.now());
      });
      const open = (name: string) => {
        const window = { name, edits: '', lastEvent: 0, ...openDocument(file, (content, base) => {
          const job = turn.then(async (): Promise<CanvasSaveResult> => {
            await later(random(60), null);
            if (random(12) === 0) return { success: false, error: 'write_failed' };
            const stored = file === base ? content
              : await mergeCanvasDocuments(base, content, file, async (b, o, t) => merge3(b, o, t).merged);
            if (stored !== file) announce(file = stored);
            return stored === content ? { success: true } : { success: true, content: stored };
          });
          turn = job;
          return job.then(result => {
            if (ordered) window.lastEvent = Math.max(window.lastEvent, Date.now() + random(20));
            return later(ordered ? window.lastEvent - Date.now() : random(20), result);
          });
        }) };
        return window;
      };
      const windows = [open('A'), open('B')];
      const append = (text: string, name: string, edit: string) => text.replace(new RegExp(`^${name}:.*`, 'm'), line => line + edit);
      let agentEdits = '';

      for (let step = 0; step < 25; step++) {
        await vi.advanceTimersByTimeAsync(random(3) * random(900));
        const window = windows[random(2)];
        const edit = `<${step}>`;
        if (random(4)) {
          window.edits += edit;
          window.type(append(window.editor.screen, window.name, edit));
        } else {
          agentEdits += edit;
          const { body, threads } = splitCanvasDocument(file);
          const comments = [...threads[0].comments, { body: edit, updatedAt: edit }];
          announce(file = joinComments(append(body, 'agent', edit), [{ ...threads[0], comments }]));
        }
      }
      const closing = Promise.all(windows.map(({ document }) => document.finish()));
      await vi.advanceTimersByTimeAsync(60_000);
      await closing;
      await vi.advanceTimersByTimeAsync(30_000);

      const [a, b] = windows;
      expect(splitCanvasDocument(file).body).toBe(`A:${a.edits}\n\nB:${b.edits}\n\nagent:${agentEdits}`);
      expect([a.editor.screen, b.editor.screen]).toEqual([file, file]);
    }
  });
});
