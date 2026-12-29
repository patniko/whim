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
import { Editor, rootCtx, defaultValueCtx, editorViewCtx } from '@milkdown/kit/core';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import { gfm } from '@milkdown/kit/preset/gfm';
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
