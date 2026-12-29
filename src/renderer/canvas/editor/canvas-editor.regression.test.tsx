// @vitest-environment happy-dom
//
// Regression coverage for canvas-editor behaviors that have silently broken before.
// Part A drives the real ProseMirror plugins directly. Part B renders the real
// <MilkdownEditor> to check what it reports, and that a throwing host callback can't
// brick the whole editor (selection / typing / autosave) for the session.

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { Editor, rootCtx, defaultValueCtx, editorViewCtx, parserCtx } from '@milkdown/kit/core';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import { gfm } from '@milkdown/kit/preset/gfm';
import { undoDepth } from '@milkdown/kit/prose/history';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { $prose } from '@milkdown/kit/utils';
import { typingEffectsPlugin, typingEffectsPluginKey } from './plugins/typing-effects-plugin';
import { hostDecorationPlugin, decorationPluginKey } from './plugins/decoration-plugin';
import { commentPlugin } from './plugins/comment-plugin';
import { presencePlugin, presencePluginKey } from './plugins/presence-plugin';
import { MilkdownEditor, type MilkdownEditorHandle } from './MilkdownEditor';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function makeEditor(initial: string) {
  const root = document.createElement('div');
  root.className = 'markdown-canvas-container';
  document.body.appendChild(root);

  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, root);
      ctx.set(defaultValueCtx, initial);
    })
    .use(commonmark)
    .use(gfm)
    .use(typingEffectsPlugin)
    .use(hostDecorationPlugin)
    .use($prose(() => commentPlugin))
    .use($prose(() => presencePlugin))
    .create();

  return { editor, view: editor.ctx.get(editorViewCtx) as EditorView };
}

function decorationCount(view: EditorView): number {
  const st = typingEffectsPluginKey.getState(view.state);
  // DecorationSet#find() returns all decorations in the set.
  return (st?.set as any)?.find?.().length ?? 0;
}

describe('canvas editor — typing effects (regression)', () => {
  it('renders a typing-effect decoration when a character is inserted', async () => {
    const { view, editor } = await makeEditor('Hello world');

    expect(decorationCount(view)).toBe(0);
    const endPos = view.state.doc.content.size - 1;
    view.dispatch(view.state.tr.insertText('!', endPos));

    const st = typingEffectsPluginKey.getState(view.state);
    expect(st!.effects.length).toBeGreaterThan(0);
    expect(st!.effects[0]!.kind).toBe('insert');
    expect(decorationCount(view)).toBeGreaterThan(0);

    editor.destroy();
  });
});

describe('canvas editor — malformed agent data (regression hardening)', () => {
  it('survives malformed presence + decoration payloads without breaking the editor', async () => {
    const { view, editor } = await makeEditor('Hello world');

    // Malformed agent/host payloads that would throw inside the plugins' transaction
    // `apply` (e.g. `'threadId' in p.cursor` on a non-object, or `.flags` on a non-RegExp
    // pattern). Pre-hardening these aborted the whole transaction and bricked the editor.
    expect(() => {
      view.dispatch(view.state.tr.setMeta(presencePluginKey, [{ userId: 'agent', name: '@agent', cursor: 5 }] as any));
    }).not.toThrow();
    expect(() => {
      view.dispatch(view.state.tr.setMeta(decorationPluginKey, [{ pattern: 'not-a-regexp' }] as any));
    }).not.toThrow();

    // The editor must still accept edits afterwards.
    const endPos = view.state.doc.content.size - 1;
    expect(() => {
      view.dispatch(view.state.tr.insertText('!', endPos));
    }).not.toThrow();
    expect(view.state.doc.textContent).toContain('Hello world!');

    editor.destroy();
  });
});

describe('canvas editor — what it reports', () => {
  let container: HTMLElement;
  let reactRoot: Root;

  beforeEach(() => {
    container = document.createElement('div');
    container.className = 'markdown-canvas-container';
    document.body.appendChild(container);
    reactRoot = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { reactRoot.unmount(); });
    container.remove();
  });

  async function render(initialContent: string, props: Partial<React.ComponentProps<typeof MilkdownEditor>>) {
    const ref = React.createRef<MilkdownEditorHandle>();
    await act(async () => {
      reactRoot.render(<MilkdownEditor ref={ref} initialContent={initialContent} theme="light" {...props} />);
    });
    await act(async () => {
      await vi.waitFor(() => expect(container.querySelector('.ProseMirror')).not.toBeNull());
      await new Promise((r) => setTimeout(r, 10));
    });
    return ref.current!;
  }

  it('reports edits by the user, not outside changes or the editor\'s own upkeep', async () => {
    const onEdit = vi.fn();
    // Milkdown renumbers this list, and gives the heading an id, on its own.
    const editor = await render('# Title\n\n1. one\n1. two\n', { onEdit });
    await act(async () => { editor.setMarkdown('# New title\n\n1. one\n1. three\n'); });
    expect(onEdit).not.toHaveBeenCalled();
    expect(editor.getMarkdown()).toBe('# New title\n\n1. one\n1. three\n');

    await act(async () => { editor.insert('four'); });
    expect(onEdit).toHaveBeenCalledOnce();
    expect(editor.getMarkdown()).toBe('# New title\n\n1. one\n1. three\n\nfour\n');
  });

  it('shows any outside change exactly, without moving the caret or adding to undo', async () => {
    let seed = 3;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const words = ['Review', 'Send', 'the', 'plan', 'to', 'team', 'update', 'draft', 'budget', '100', '1000'];
    const line = () => Array.from({ length: 1 + random(4) }, () => words[random(words.length)]).join(' ');
    const layouts: Array<(lines: string[]) => string> = [
      lines => lines.join('\n\n'),
      lines => lines.map(l => `- ${l}`).join('\n'),
      lines => lines.map(l => `- [ ] ${l}`).join('\n'),
      lines => lines.map((l, i) => `${i % 2 ? '  - ' : '- '}${l}`).join('\n'),
      lines => lines.map((l, i) => `${i + 1}. ${l}`).join('\n'),
      lines => `| a | b |\n| - | - |\n${lines.map(l => `| ${l} | ${l.length} |`).join('\n')}`,
      lines => lines.map(l => `## ${l}\n\n${l}`).join('\n\n'),
      lines => lines.map(l => [l, `> ${l}`, `\`\`\`\n${l}\n\`\`\``, `- ${l}\n- ${l}`][l.length % 4]).join('\n\n'),
    ];
    const make = vi.spyOn(Editor, 'make');
    const editor = await render('x', {});
    const { ctx } = make.mock.results[0].value as Editor;
    make.mockRestore();
    const view = ctx.get(editorViewCtx);
    // Headings get their ids from the editor, so a fresh document has none.
    const content = (doc: ProseNode) => JSON.stringify(doc.toJSON()).replace(/"id":"[^"]*"/g, '');

    for (let round = 0; round < 240; round++) {
      const layout = layouts[round % layouts.length];
      const title = round % 3 ? '# Title\n\n' : '';
      const lines = ['CARET here', ...Array.from({ length: 1 + random(6) }, line)];
      const changed = [...lines];
      for (let edits = 0; edits <= random(3); edits++) {
        const at = 1 + random(changed.length);
        const op = random(3);
        if (op === 0) changed.splice(at, 1);
        else changed.splice(at, op - 1, line());
      }
      const after = `${title}${layout(changed)}\n`;
      act(() => { editor.setMarkdown(`${title}${layout(lines)}\n`); });
      let caret = -1;
      view.state.doc.descendants((node, pos) => { if (caret < 0 && node.text?.startsWith('CARET')) caret = pos + 3; });
      act(() => { view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, caret))); });
      const undoable = undoDepth(view.state);

      act(() => { editor.setMarkdown(after); });

      expect(editor.getMarkdown()).toBe(after);
      expect(content(view.state.doc)).toBe(content(ctx.get(parserCtx)(after)));
      const { $from } = view.state.selection;
      expect([$from.parent.textContent, $from.parentOffset]).toEqual(['CARET here', 3]);
      expect(undoDepth(view.state)).toBe(undoable);
    }
  });

  /** The editor's view, for what a user does with the keyboard and the mouse. */
  async function renderView(initialContent: string, props: Partial<React.ComponentProps<typeof MilkdownEditor>>) {
    const make = vi.spyOn(Editor, 'make');
    const editor = await render(initialContent, props);
    const view = (make.mock.results[0].value as Editor).ctx.get(editorViewCtx);
    make.mockRestore();
    const type = (text: string) => act(() => { view.dispatch(view.state.tr.insertText(text)); });
    return { editor, view, type };
  }

  it('replaces "Untitled" with what is typed first', async () => {
    const onSelectionChange = vi.fn();
    const { editor, type } = await renderView('# Untitled\n', { onSelectionChange });
    act(() => { editor.focus(); });
    expect(onSelectionChange).not.toHaveBeenCalledWith(true); // Offers to comment on it would only be in the way.
    type('Summer party');
    expect(editor.getMarkdown()).toBe('# Summer party\n');
  });

  it.each([
    ['# Title\n', '# Title\n\nbelow\n'],
    ['- one\n- two\n', '- one\n- two\n\nbelow\n'],
    ['```\ncode\n```\n', '```\ncode\n```\n\nbelow\n'],
    ['Some text\n', 'belowSome text\n'], // The browser moves the caret to the end of it, which a test can't.
  ])('starts a line where the user clicks below %j', async (before, after) => {
    const onEdit = vi.fn();
    const { editor, view, type } = await renderView(before, { onEdit });
    act(() => { view.dom.dispatchEvent(new MouseEvent('click', { bubbles: true, clientY: 500 })); });
    expect(onEdit).not.toHaveBeenCalled();
    expect(editor.getMarkdown()).toBe(before);
    type('below');
    expect(editor.getMarkdown()).toBe(after);
  });

  it('keeps applying and reporting edits even if host callbacks throw', async () => {
    let edits = 0;
    const editor = await render('Hello world', {
      // Both run inside the editor's transaction pipeline, where an unguarded throw
      // would stop typing, selection and autosave.
      onEdit: () => { edits += 1; throw new Error('boom: onEdit'); },
      onSelectionChange: () => { throw new Error('boom: onSelectionChange'); },
    });
    await act(async () => { editor.insert('one'); });
    await act(async () => { editor.insert('two'); });

    expect(editor.getMarkdown()).toContain('one');
    expect(editor.getMarkdown()).toContain('two');
    expect(edits).toBe(2);
  });
});
