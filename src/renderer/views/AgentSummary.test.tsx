// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { agentStore } from '../state/agent-store';
import { spaceStore } from '../state/space-store';
import { AgentSummary } from './AgentSummary';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

it('sums up workers and spaces, and stays away when there are no workers', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const show = (workers: object, spaces: object) => act(() => {
    agentStore.setPage({ items: [], nextCursor: null, counts: { running: 0, waiting: 0, completed: 0, failed: 0, ...workers } } as any);
    spaceStore.setPage({ items: [], nextCursor: null, total: 0, counts: { open: 0, closed: 0, scheduled: 0, recurring: 0, ...spaces } } as any);
    root.render(<AgentSummary />);
  });
  const lines = () => [...host.querySelectorAll('p')].map(line => line.textContent);

  show({ waiting: 1, completed: 2, failed: 1 }, { open: 4, scheduled: 2, recurring: 1 });
  expect(lines()).toEqual(['1 worker needs you, 2 finished and 1 failed.', 'You have 4 open spaces. 2 have a due date and 1 repeats.']);
  show({ completed: 3 }, { open: 1 });
  expect(lines()).toEqual(['3 workers finished.', 'You have 1 open space.']);
  show({}, { open: 1 });
  expect(host.innerHTML).toBe('');
  act(() => root.unmount());
});
