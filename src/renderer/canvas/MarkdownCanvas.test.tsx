// @vitest-environment happy-dom
//
// The real canvas, editors and save logic, driven through the functions app.ts uses.
// Only the bridge to the main process is replaced, by a file that merges and
// announces changes the way `canvas:write` does.

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor, editorViewCtx } from '@milkdown/kit/core';
import { splitBlock } from '@milkdown/kit/prose/commands';
import { undo } from '@milkdown/kit/prose/history';
import { TextSelection } from '@milkdown/kit/prose/state';
import { joinComments, mergeCanvasDocuments, splitCanvasDocument, type CommentThread } from '../../shared/canvas-document';
import { merge3 } from '../../shared/text-merge';
import * as canvas from './mount';

const wait = (ms = 0) => act(async () => { await new Promise(resolve => { setTimeout(resolve, ms); }); });
const find = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const findAll = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const button = (label: string) => findAll('button')
  .find(element => element.textContent!.trim() === label || element.getAttribute('aria-label') === label)!;
const click = (element: HTMLElement) => act(async () => { element.click(); });
const text = () => canvas.getCanvasContent();
const notice = () => find('.canvas-notice')?.textContent;

let editors: Array<{ value: Editor }>;
const view = () => editors[editors.length - 1].value.ctx.get(editorViewCtx);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
  const box = { left: 10, top: 10, right: 60, bottom: 26, width: 50, height: 16 } as DOMRect;
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(box);
  // ProseMirror moves the caret with this in Chromium; happy-dom doesn't have it.
  Object.assign(Object.getPrototypeOf(document.getSelection()), { modify: () => {} });
  editors = vi.spyOn(Editor, 'make').mock.results as typeof editors;
});

afterEach(async () => {
  await act(async () => { await canvas.unmountCanvas(false); });
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(content: string, { api, ...options }: Partial<canvas.MountCanvasOptions> & { api?: object } = {}) {
  const file = {
    text: content,
    writes: 0,
    error: undefined as string | undefined,
    /** Another window or an agent writes the file. */
    change: (next: string) => act(async () => { canvas.replaceCanvasContent(file.text = next); }),
  };
  const status = vi.fn<(message: string) => void>();
  vi.stubGlobal('whimAPI', {
    getSetting: async () => null,
    writeCanvas: async (_id: string, sent: string, base: string) => {
      if (file.error) return { success: false, error: file.error };
      file.writes++;
      file.text = file.text === base ? sent
        : await mergeCanvasDocuments(base, sent, file.text, async (b, o, t) => merge3(b, o, t).merged);
      return file.text === sent ? { success: true } : { success: true, content: file.text };
    },
    pasteFile: async (_id: string, filename: string) => ({ filename, relativePath: `uploads/${filename}` }),
    transcribe: async () => 'Buy *milk*',
    ...api,
  });
  const root = document.createElement('div');
  document.body.append(root);
  await act(async () => {
    canvas.mountCanvas(root, {
      spaceId: 'space', content, theme: 'light', onDirtyChange: () => {}, onSaveStatus: status,
      personas: [{ id: '1', handle: 'coder', instructions: '', model: 'm', runLocation: 'local' }],
      ...options,
    });
    await vi.waitFor(() => expect(find('.ProseMirror')).not.toBeNull());
  });
  await wait(10);
  return { file, status };
}

const close = async () => {
  let result!: Awaited<ReturnType<typeof canvas.unmountCanvas>>;
  await act(async () => { result = await canvas.unmountCanvas(); });
  return result;
};

/** Select `quote`, or put the caret at its end, as a click would. */
async function select(quote: string, collapsed = false) {
  let from = -1;
  view().state.doc.descendants((node, pos) => {
    if (from < 0 && node.text?.includes(quote)) from = pos + node.text.indexOf(quote);
  });
  await act(async () => {
    view().dom.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    view().dispatch(view().state.tr.setSelection(
      TextSelection.create(view().state.doc, collapsed ? from + quote.length : from, from + quote.length)));
  });
}
const caretAfter = (quote: string) => select(quote, true);

const type = (typed: string) => act(async () => {
  for (const letter of typed) view().dispatch(view().state.tr.insertText(letter));
});
const remove = () => act(async () => { view().dispatch(view().state.tr.deleteSelection()); });
const undoAll = () => act(async () => { while (undo(view().state, view().dispatch)); });

async function press(key: string, target: Element = view().dom) {
  const keyCode = { Escape: 27, Enter: 13 }[key] ?? 0;
  const event = new KeyboardEvent('keydown', { key, keyCode, bubbles: true, cancelable: true } as KeyboardEventInit);
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

async function write(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function comment(quote: string, body: string) {
  await select(quote);
  await click(button('Comment'));
  await write(find('.md-comment-input'), body);
  await click(findAll('.md-comment-btn-primary')[0]);
}

const highlighted = () => findAll('.whim-comment').map(element => element.textContent).join('');
const threads = (content: string) => splitCanvasDocument(content).threads;

// What Milkdown would write differently: bullets, rules, tables, breaks, fences, brackets.
const ODD = [
  '---', '# note', 'version: 1.10', 'empty:', '---', '# Title', '', '* a', '* b', '', '***', '',
  'first<br>second [[Page]] [!NOTE] $a_1$ snake_case', '', '```ts title="x.ts"', 'const a = 1;', '```', '',
  '| a | b |', '|---|---|', '| 1 | 2 |', '', '_Last_', '',
].join('\n');

describe('what a canvas writes', () => {
  it('is nothing when it was only opened, changed from outside, and closed', async () => {
    const { file } = await open(ODD);
    await click(button('Bold'));
    expect(text()).toBe(ODD);
    const changed = ODD.replace('* b', '* b by agent');
    await file.change(changed);
    await act(async () => { canvas.toggleCanvasMode(); });
    await act(async () => { canvas.toggleCanvasMode(); });
    expect(await close()).toEqual({ success: true });
    expect(file).toMatchObject({ text: changed, writes: 0 });
  });

  it('is what the user typed, with everything else as it was', async () => {
    const { file } = await open(ODD);
    await caretAfter('second');
    await type('!');
    await caretAfter('const a = 1;');
    await type('2');
    await caretAfter('Last');
    await type('!');
    await close();
    expect(file.text).toBe(ODD.replace('second', 'second!').replace('= 1;', '= 1;2').replace('_Last_', '_Last!_'));
  });

  it('is only the property that was edited, or none of a block it cannot read', async () => {
    const { file } = await open(ODD.replace('empty:', 'name: Old'));
    await click(find('.frontmatter-header'));
    await write(find('.frontmatter-input'), 'New');
    await close();
    expect(file.text).toBe(ODD.replace('empty:', 'name: New'));

    const broken = '---\ntitle: [unfinished\n---\nBody\n';
    const { file: second } = await open(broken);
    expect(view().dom.textContent).toBe('Body');
    expect(find('.markdown-canvas-container').textContent).toContain('whim can’t read the properties');
    await caretAfter('Body');
    await type('!');
    await close();
    expect(second.text).toBe(broken.replace('Body', 'Body!'));
  });

  it('waits when saving fails: the canvas stays open with its text', async () => {
    const { file, status } = await open('one\n');
    file.error = 'Your disk is full.';
    await caretAfter('one');
    await type('!');
    expect(await close()).toEqual({ success: false, error: 'Your disk is full.' });
    expect(text()).toBe('one!\n');
    expect(status).toHaveBeenLastCalledWith('Couldn’t save. Trying again soon…');
    expect(notice()).toBe('Your disk is full.');
    file.error = undefined;
    await act(async () => { await canvas.saveCanvas(); });
    expect(notice()).toBeUndefined();
    expect((await close()).success).toBe(true);
    expect(file.text).toBe('one!\n');
    expect(text()).toBeNull();
  });

  it('is never an earlier version that was only looked at', async () => {
    const old = joinComments('---\nname: x\n---\n- [ ] old\n', [{ id: 'a', quote: 'old', anchor: {}, comments: [{ body: 'q', updatedAt: '' }] }]);
    const { file } = await open(old, { readOnly: true });
    await file.change('current');
    expect(view().dom.getAttribute('contenteditable')).toBe('false');
    expect(findAll('[role="toolbar"], .canvas-mic-btn, .whim-comment, input:not(:disabled)')).toEqual([]);
    expect(text()).toBe(old);
    expect(await canvas.saveCanvas()).toEqual({ success: true });
    await close();
    expect(file.writes).toBe(0);
  });
});

describe('changes by an agent', () => {
  it('join unsaved typing, and undo only takes back the typing', async () => {
    const { file } = await open('# T\n\none\n\ntwo\n');
    await caretAfter('one');
    await type(' mine');
    await file.change('# T\n\none\n\ntwo by agent\n');
    await type('!');
    expect(text()).toBe('# T\n\none mine!\n\ntwo by agent\n');
    await act(async () => { undo(view().state, view().dispatch); });
    await close();
    expect(file.text).toBe('# T\n\none\n\ntwo by agent\n');
  });

  it.each(['rendered', 'raw'])('keep an unsaved comment next to a new reply (%s)', async mode => {
    const question: CommentThread = { id: 'a', quote: 'alpha', anchor: { suffix: ' beta' }, comments: [{ body: 'why?', updatedAt: '1' }] };
    const { file } = await open(joinComments('alpha beta', [question]));
    await comment('beta', 'mine');
    if (mode === 'raw') await act(async () => { canvas.toggleCanvasMode(); });
    await file.change(joinComments('alpha beta', [{ ...question, comments: [...question.comments, { body: '[bot] because', updatedAt: '2' }] }]));
    await close();
    expect(threads(file.text).map(({ comments }) => comments.map(({ body }) => body))).toEqual([['why?', '[bot] because'], ['mine']]);
  });
});

describe('comments', () => {
  it('stay on their text while it is edited, replaced, saved and opened again', async () => {
    const { file } = await open('The quick brown fox jumps\n');
    await comment('quick brown', 'Check');
    await caretAfter('qui');
    await type('XX');
    expect(highlighted()).toBe('quiXXck brown');
    await close();
    expect(threads(file.text)[0].quote).toBe('quiXXck brown');

    await open(file.text);
    expect(highlighted()).toBe('quiXXck brown');
    await select('quiXXck brown');
    await type('slow red');
    expect(highlighted()).toBe('slow red');
  });

  it('go to what is typed instead of a deleted word, not to the same word in another sentence', async () => {
    const { file } = await open('Plan the whole week\n\nPlan the whole week\n');
    await comment('Plan', 'Really?');
    await select('Plan');
    await remove();
    expect(highlighted()).toBe('');
    expect(button('1 comment without a place')).toBeTruthy();
    await type('Draft');
    await act(async () => { splitBlock(view().state, view().dispatch); });
    await type('Then');
    expect(highlighted()).toBe('Draft');
    await close();
    expect(threads(file.text)).toMatchObject([{ quote: 'Draft', comments: [{ body: 'Really?' }] }]);
  });

  it('go to what is written in their place later, or along with their text when it is moved', async () => {
    await open('Send the plan to the team\n\nThanks\n');
    await comment('plan', 'Which one?');
    await select('plan');
    await remove();
    await caretAfter('Thanks');
    await type('!');
    expect(highlighted()).toBe('');
    await caretAfter('Send the ');
    await type('letter');
    expect(highlighted()).toBe('letter');

    await undoAll();
    expect(highlighted()).toBe('plan');
    await select('plan');
    await remove();
    await caretAfter('Thanks');
    await act(async () => { view().dispatch(view().state.tr.insertText('plan')); });
    await type('s');
    expect(highlighted()).toBe('plan');
  });

  it('without a place can still be read, resolved and deleted', async () => {
    const { file } = await open('The quick brown fox jumps\n');
    await comment('quick', 'One');
    await comment('brown', 'Two');
    await select('quick brown fox');
    await type('x');
    await click(button('2 comments without a place'));
    await click(findAll('button.md-comment-item')[0]);
    expect(find('.md-comment-popover').textContent).toContain('One');
    await click(button('Resolve thread'));
    await press('Escape', find('.md-comment-popover'));
    await click(button('1 comment without a place'));
    await click(findAll('button.md-comment-item')[0]);
    await click(button('Delete thread'));
    expect(find('.md-unplaced-btn')).toBeNull();
    await close();
    expect(threads(file.text)).toMatchObject([{ quote: 'quick', resolvedAt: expect.any(String) }]);
  });

  it('close on Escape without losing a draft, and otherwise leave Escape to the app', async () => {
    await open('The quick brown fox\n\nother\n');
    await comment('quick', 'Check');
    await caretAfter('other');
    expect((await press('Escape')).defaultPrevented).toBe(false);
    await caretAfter('qui');
    await write(find('.md-comment-input'), 'half a rep');
    expect((await press('Escape', find('.md-comment-input'))).defaultPrevented).toBe(true);
    expect(find('.md-comment-popover')).toBeNull();
    await caretAfter('other');
    await caretAfter('qui');
    expect(find<HTMLTextAreaElement>('.md-comment-input').value).toBe('half a rep');
  });

  it('are in the file before the agent they mention starts', async () => {
    let onDisk = '';
    const { file } = await open('The quick fox\n', { onAgentMentioned: () => { onDisk = file.text; } });
    await comment('quick', '@coder please check');
    await wait();
    expect(threads(onDisk)[0].comments[0].body).toBe('@coder please check');
  });
});

describe('an agent working on a comment', () => {
  it('is approved in the comment, which shows exactly what it will do', async () => {
    const approveAgent = vi.fn(async () => {});
    const command = 'rm -rf build && npm run build -- --mode production';
    await open(joinComments('The quick fox', [{ id: 'a', quote: 'quick', anchor: {}, comments: [{ body: '@coder', updatedAt: '' }] }]), {
      api: { approveAgent },
      agentThreadStatuses: [{ threadId: 'a', agentId: 'agent-1', status: 'waiting', label: 'Agent waiting for you' }],
      agentInteractions: [{ kind: 'approval', agentId: 'agent-1', requestId: 'r1', permissionKind: 'shell', intention: 'Build', detail: command }],
    });
    await caretAfter('qui');
    expect(find('.md-comment-popover').textContent).toContain(command);
    await click(button('Approve'));
    expect(approveAgent).toHaveBeenCalledExactlyOnceWith('agent-1', 'r1', true);
  });
});

describe('mentions in the text', () => {
  it('start an agent once, on Enter at the end of the line, with the request', async () => {
    const onInlineMention = vi.fn();
    await open('Old: @coder do it\n\nNew:\n', { onInlineMention });
    await caretAfter('do it');
    await press('Enter');
    await caretAfter('New:');
    await type(' @co');
    expect(find('[role="option"][aria-selected="true"]').textContent).toContain('@coder');
    expect((await press('Escape')).defaultPrevented).toBe(true);
    await type('d');
    await press('Enter');
    expect(view().dom.textContent).toContain('New: @coder ');
    await press('Enter');
    await wait();
    expect(onInlineMention).not.toHaveBeenCalled();

    await caretAfter('New: @coder ');
    await type('fix it');
    expect(find('.md-mention-ready').dataset.hint).toBe('↵ starts @coder');
    await press('Enter');
    await caretAfter('fix it');
    await press('Enter');
    await wait();
    expect(onInlineMention).toHaveBeenCalledExactlyOnceWith('coder', '@coder fix it', expect.any(Number));
  });

  it('show which agent is at work there', async () => {
    await open('Ask @coder first, then @coder again\n');
    await act(async () => {
      canvas.updateCanvasPresence([{ userId: '3f2b9c1e', cursor: { prefix: '@coder', suffix: ' again' }, status: 'Running…' }]);
      canvas.updateCanvasAgentUsers([{ id: '3f2b9c1e', username: 'coder' }]);
    });
    expect(find('.whim-presence-label').textContent).toBe('@coder · Running…');
    expect(find('.whim-presence').previousSibling!.textContent).toMatch(/then @coder$/);
  });
});

/** Paste or drop with these files and text on the clipboard. */
async function give(target: Element, kind: 'paste' | 'drop', files: File[], data: Record<string, string> = {}) {
  const transfer = { files, types: files.length ? ['Files'] : Object.keys(data), getData: (type: string) => data[type] ?? '' };
  const event = Object.assign(new Event(kind, { bubbles: true, cancelable: true }), { clientX: 1, clientY: 1 });
  Object.defineProperty(event, kind === 'paste' ? 'clipboardData' : 'dataTransfer', { value: transfer });
  await act(async () => { target.dispatchEvent(event); });
  // Milkdown hides its drop indicator 30 ms later, which fails once the editor is gone.
  await wait(kind === 'drop' ? 40 : 5);
}

describe('files', () => {
  it('of any type and name become links and pictures where they were pasted', async () => {
    await open('Start end\n');
    await caretAfter('Start');
    await give(view().dom, 'paste', [new File(['x'], 'Q3 [final] 100% (v2).pdf', { type: 'application/pdf' })]);
    expect(find('.ProseMirror a').textContent).toBe('📎 Q3 [final] 100% (v2).pdf');
    expect(find('.ProseMirror a').getAttribute('href')).toBe('uploads/Q3 [final] 100%25 (v2).pdf');
    await give(view().dom, 'paste', [new File(['x'], 'Shot at 3.45.00\u202fPM.png', { type: 'image/png' })]);
    expect(find('.ProseMirror img').getAttribute('alt')).toBe('Shot at 3.45.00\u202fPM.png');
    expect(text()).toMatch(/^Start\[.* end\n$/);
  });

  it('give way to text that was copied with them, but not to their own names', async () => {
    await open('A \n');
    await caretAfter('A');
    await give(view().dom, 'paste', [new File(['x'], 'image.png', { type: 'image/png' })], { 'text/plain': 'cell' });
    expect(text()).toBe('Acell\n');
    await give(view().dom, 'paste', [new File(['x'], 'a.txt')], { 'text/plain': 'a.txt' });
    expect(text()).toContain('(uploads/a.txt)');
  });

  it('that cannot be added are named in a message', async () => {
    const pasteFile = async (_id: string, filename: string) => {
      if (filename === 'c.txt') throw new Error('disconnected');
      return { error: 'Your disk is full.' };
    };
    await open('a\n', { api: { pasteFile } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const large = new File(['x'], 'big.mov');
    Object.defineProperty(large, 'size', { value: 26 * 1024 * 1024 });
    await give(view().dom, 'drop', [large, new File(['x'], 'b.txt'), new File(['x'], 'c.txt')]);
    expect(notice()).toBe('“big.mov” is larger than 25 MB, so it can’t be added. “b.txt”: Your disk is full. Couldn’t add “c.txt”.');
    expect(text()).toBe('a\n');
  });

  it('go to the caret in raw mode too, and never above the properties', async () => {
    await open('---\na: 1\n---\nOne\n\nTwo\n');
    await act(async () => { canvas.toggleCanvasMode(); });
    const raw = find<HTMLTextAreaElement>('.canvas-raw-editor');
    await give(raw, 'drop', [new File(['x'], 'a b.txt')]);
    expect(text()).toBe('---\na: 1\n---\nOne\n\nTwo\n\n[📎 a b.txt](<uploads/a b.txt>)\n');
    raw.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    raw.setSelectionRange(16, 16);
    await give(raw, 'paste', [new File(['x'], 'c.txt')]);
    expect(text()).toContain('\nOne[📎 c.txt](uploads/c.txt)\n\nTwo');
  });
});

describe('links put into the text', () => {
  it('get a paragraph of their own, go to the caret, or link the selection', async () => {
    await open('- one\n- two\n');
    await act(async () => { canvas.appendCanvasLink('My page', 'my page.md'); });
    expect(text()).toBe('- one\n- two\n\n[My page](<my page.md>)\n');
    await select('two');
    await act(async () => { canvas.appendCanvasLink('Page', 'p.md'); });
    await caretAfter('one');
    await act(async () => { canvas.appendCanvasLink('Page', 'q.md'); });
    expect(text()).toBe('- one[Page](q.md)\n- [two](p.md)\n\n[My page](<my page.md>)\n');
  });

  it('come from the search that was typed, not from older results', async () => {
    const listSpacePage = vi.fn(async ({ query }: { query: string }) => ({
      items: [{ id: query || 'recent', description: `Space ${query}`, status: 'open' }], nextCursor: null, total: 1,
    }));
    await open('a\n', { api: { listSpacePage } });
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', metaKey: true, cancelable: true })); });
    await wait(220);
    expect(findAll('[role="option"]')).toHaveLength(1);
    await write(find('.space-link-picker-input'), 'plan');
    await press('Enter', find('.space-link-picker-input'));
    await wait(220);
    expect(text()).toBe('a\n\n[Space plan](whim://space/plan)\n');
  });

  it('replace exactly what was extracted to a page', async () => {
    let extracted!: { markdown: string; replace: (markdown: string) => void };
    const { file } = await open('# T\n\nsame **same** same\n\n- a\n- b\n', {
      onExtractToPage: (markdown, replace) => { extracted = { markdown, replace }; },
    });
    await select('same');
    const from = view().state.selection.from + 5;
    await act(async () => { view().dispatch(view().state.tr.setSelection(TextSelection.create(view().state.doc, from, from + 4))); });
    await click(button('Extract to page'));
    expect(extracted.markdown).toBe('**same**');
    await file.change(file.text.replace('# T', '# Title by agent'));
    await act(async () => { extracted.replace('[Page](p.md)'); });
    expect(text()).toBe('# Title by agent\n\nsame [Page](p.md) same\n\n- a\n- b\n');
  });
});

describe('voice clips', () => {
  let audio: string[];
  let microphones: number;

  class FakeRecorder extends EventTarget {
    state = 'inactive';
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      setTimeout(() => {
        for (const chunk of audio) this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob([chunk]) }));
        this.dispatchEvent(new Event('stop'));
      });
    }
  }

  beforeEach(() => {
    audio = ['sound'];
    microphones = 0;
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('AudioContext', class {
      createMediaStreamSource() { return { connect() {} }; }
      createAnalyser() { return { frequencyBinCount: 1, getByteFrequencyData() {} }; }
      async decodeAudioData() { return { getChannelData: () => new Float32Array(1) }; }
      async close() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(new Proxy({}, { get: () => () => {}, set: () => true }) as never);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => { microphones++; return { getTracks: () => [{ stop: () => { microphones--; } }] }; } },
    });
  });

  const record = async () => { await click(button('Record voice clip')); await wait(5); };
  const stop = async () => { await click(button('Stop recording')); await wait(20); };

  it('land where the recording started, whatever happened to the text since', async () => {
    const { file } = await open('First\n\nSecond\n');
    await caretAfter('First');
    await record();
    expect(find('.md-place').textContent).toBe('Recording…');
    await caretAfter('Second');
    await type('!');
    await file.change('# New\n\nFirst\n\nSecond\n');
    await stop();
    expect(text()).toMatch(/^# New\n\nFirst\n\n\[🎵 (voice-\d+\.webm)\]\(uploads\/\1\)\n\nBuy \\\*milk\\\*\n\nSecond!\n$/);
    expect(find('.md-place')).toBeNull();
    expect(microphones).toBe(0);
  });

  it('are finished and kept when the canvas closes, also from raw mode', async () => {
    const { file } = await open('a\n');
    await record();
    await act(async () => { canvas.toggleCanvasMode(); });
    expect(await close()).toEqual({ success: true });
    expect(file.text).toMatch(/^a\n\n\[🎵 voice-\d+\.webm\].*\n\nBuy \\\*milk\\\*\n$/);
  });

  it('that cannot be saved keep the canvas open until they are saved or discarded', async () => {
    let works = false;
    const pasteFile = async (_id: string, filename: string) => works ? { filename, relativePath: `uploads/${filename}` } : { error: 'Your disk is full.' };
    const { file } = await open('a\n', { api: { pasteFile } });
    await record();
    expect(await close()).toEqual({ success: false, error: 'A recording isn’t saved yet. Try again, or discard it.' });
    expect(notice()).toMatch(/^“voice-\d+\.webm”: Your disk is full\.$/);
    works = true;
    await click(button('Try again'));
    await wait(20);
    expect(text()).toMatch(/voice-\d+\.webm/);

    works = false;
    await record();
    await stop();
    await click(button('Discard'));
    expect(find('.md-place')).toBeNull();
    expect((await close()).success).toBe(true);
    expect(file.text.match(/🎵/g)).toHaveLength(1);
  });

  it('without sound leave nothing behind', async () => {
    audio = [];
    await open('a\n');
    await record();
    await stop();
    expect(notice()).toBe('Nothing was recorded. Check your microphone.');
    expect(find('.md-place')).toBeNull();
    expect(text()).toBe('a\n');
  });
});
