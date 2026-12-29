import React, { lazy, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WorkerTiles } from './WorkerTiles';
import { FeatureBoundary } from '../FeatureBoundary';
const ChatView = lazy(() => import('../chat/ChatView').then(module => ({ default: module.ChatView })));

export interface CanvasWorkerPanelOptions {
  spaceId: string;
  onChatPaneToggle: (open: boolean) => void;
  onOpenCli: (agentId: string) => void;
}

let tilesRoot: Root | null = null;
let chatRoot: Root | null = null;
let options: CanvasWorkerPanelOptions | null = null;
let chatPane: HTMLElement | null = null;
let selectedAgentId: string | null = null;
/** The worker's tile, which gets focus back when its chat closes. */
let opener: HTMLElement | null = null;

function render(): void {
  if (!options) return;
  tilesRoot?.render(<WorkerTiles spaceId={options.spaceId} selectedAgentId={selectedAgentId} onSelectAgent={selectAgent} />);
  chatRoot?.render(selectedAgentId && (
    <FeatureBoundary><Suspense fallback={<p role="status">Loading chat…</p>}>
      <ChatView agentId={selectedAgentId} spaceId={options.spaceId} onClose={closeCanvasChatPane} onOpenCli={options.onOpenCli} />
    </Suspense></FeatureBoundary>
  ));
  chatPane?.classList.toggle('hidden', !selectedAgentId);
}

function selectAgent(agentId: string): void {
  if (selectedAgentId === agentId) {
    closeCanvasChatPane();
    return;
  }
  opener = document.activeElement as HTMLElement | null;
  selectedAgentId = agentId;
  render();
  options?.onChatPaneToggle(true);
}

export function mountCanvasWorkerPanel(tilesEl: HTMLElement, chatPaneEl: HTMLElement, panelOptions: CanvasWorkerPanelOptions): void {
  unmountCanvasWorkerPanel();
  options = panelOptions;
  chatPane = chatPaneEl;
  tilesRoot = createRoot(tilesEl);
  chatRoot = createRoot(chatPaneEl);
  render();
}

export function unmountCanvasWorkerPanel(): void {
  tilesRoot?.unmount();
  chatRoot?.unmount();
  chatPane?.classList.add('hidden');
  tilesRoot = chatRoot = options = chatPane = selectedAgentId = opener = null;
}

export function isCanvasChatPaneOpen(): boolean {
  return selectedAgentId !== null;
}

export function closeCanvasChatPane(): void {
  if (!selectedAgentId) return;
  selectedAgentId = null;
  render();
  options?.onChatPaneToggle(false);
  opener?.focus();
  opener = null;
}
