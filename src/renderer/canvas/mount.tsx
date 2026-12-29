import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { CanvasSaveResult } from '../../shared/ipc-contract';
import { MarkdownCanvas, type EditorMode, type MarkdownCanvasHandle, type MarkdownCanvasProps } from './MarkdownCanvas';
import type { CanvasAgentInteraction, CanvasPresence, CanvasUser, CanvasDecoration, CanvasThreadAgentStatus } from './types';

let root: Root | null = null;
let canvasRef: React.RefObject<MarkdownCanvasHandle | null> = React.createRef();

export interface MountCanvasOptions extends Omit<MarkdownCanvasProps, 'initialContent'> {
  /** The exact text of the file. */
  content: string;
}

export function mountCanvas(container: HTMLElement, { content, ...options }: MountCanvasOptions): void {
  if (root) {
    root.unmount();
  }

  canvasRef = React.createRef();
  root = createRoot(container);
  flushSync(() => root!.render(<MarkdownCanvas ref={canvasRef} initialContent={content} {...options} />));
}

/** Close the canvas. When its text can't be saved, it stays open. */
export async function unmountCanvas(save = true): Promise<CanvasSaveResult> {
  if (save) {
    const result = await finishCanvas();
    if (!result.success) return result;
  }
  if (root) {
    root.unmount();
    root = null;
  }
  return { success: true };
}

/** The text of the open document, or null when there is none. */
export function getCanvasContent(): string | null {
  return canvasRef.current?.getContent() ?? null;
}

export async function saveCanvas(): Promise<CanvasSaveResult> {
  return canvasRef.current?.save() ?? { success: true };
}

/** Save everything, including a recording or file that is still on its way. */
export async function finishCanvas(): Promise<CanvasSaveResult> {
  return canvasRef.current?.finish() ?? { success: true };
}

export function setCanvasTheme(theme: 'light' | 'dark'): void {
  canvasRef.current?.setTheme(theme);
}

export function updateCanvasPresence(presence: CanvasPresence[]): void {
  canvasRef.current?.updatePresence(presence);
}

export function updateCanvasAgentThreadStatuses(statuses: CanvasThreadAgentStatus[]): void {
  canvasRef.current?.updateAgentThreadStatuses(statuses);
}

export function updateCanvasAgentInteractions(interactions: readonly CanvasAgentInteraction[]): void {
  canvasRef.current?.updateAgentInteractions(interactions);
}

export function updateCanvasDecorations(decorations: readonly CanvasDecoration[]): void {
  canvasRef.current?.updateDecorations(decorations);
}

export function updateCanvasAgentUsers(users: CanvasUser[]): void {
  canvasRef.current?.updateAgentUsers(users);
}

/** Show text that is in the file already, such as an agent's edit. */
export function replaceCanvasContent(content: string): void {
  canvasRef.current?.replaceContent(content);
}

export function updateCanvasFrontmatter(frontmatter: Record<string, unknown>): void {
  canvasRef.current?.updateFrontmatter(frontmatter);
}

export function toggleCanvasMode(): { mode: EditorMode } {
  return canvasRef.current?.toggleMode() ?? { mode: 'rendered' };
}

export function getCanvasEditorMode(): EditorMode {
  return canvasRef.current?.getEditorMode() ?? 'rendered';
}

/** Link the selected text, or insert a link where the caret is. */
export function appendCanvasLink(label: string, url: string): void {
  canvasRef.current?.insertLink(label, url);
}

/** Swap the selected text for Markdown, if it still reads `search`. */
export function replaceCanvasText(search: string, replacement: string): void {
  if (canvasRef.current?.getSelectedText().trim() === search.trim()) canvasRef.current.replaceSelection(replacement);
}

export function getCanvasSelectedText(): string {
  return canvasRef.current?.getSelectedText() ?? '';
}

export function focusCanvasEditor(): void {
  canvasRef.current?.focus();
}
