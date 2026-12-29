import React from 'react';
import { createRoot } from 'react-dom/client';
import { AgentSummary } from './AgentSummary';
import { FocusBanner, type FocusBannerActions } from './FocusBanner';
import { MainList, type MainListProps } from './MainList';

/** Render the main window's lists. The page keeps them for as long as it lives. */
export function mountLists(options: {
  spaceListHost: HTMLElement;
  agentSummaryHost: HTMLElement;
  focusBannerHost: HTMLElement;
  lists: MainListProps;
  focusBanner: FocusBannerActions;
}): void {
  createRoot(options.spaceListHost).render(<MainList {...options.lists} />);
  createRoot(options.agentSummaryHost).render(<AgentSummary />);
  createRoot(options.focusBannerHost).render(<FocusBanner actions={options.focusBanner} />);
}
