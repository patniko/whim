import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChatView, type ChatViewProps } from './ChatView';

let root: Root | null = null;

export function mountChat(container: HTMLElement, options: ChatViewProps): void {
  root?.unmount();
  root = createRoot(container);
  root.render(<ChatView {...options} />);
}

export function unmountChat(): void {
  root?.unmount();
  root = null;
}
