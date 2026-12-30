// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentPendingInteractions } from '../../shared/ipc-contract';
import { WorkerTiles } from './WorkerTiles';

let root: Root;
let host: HTMLDivElement;
let listeners: Set<(data: unknown) => void>;
let pending: AgentPendingInteractions;
let api: Record<string, ReturnType<typeof vi.fn>>;
beforeEach(() => {
  listeners = new Set();
  pending = { approvals: [], userInputs: [], elicitations: [], sandboxBlocks: [] };
  const listen = (callback: (data: unknown) => void) => {
    listeners.add(callback);
    return () => { listeners.delete(callback); };
  };
  api = {
    listAgents: vi.fn(async () => [{ agentId: 'a', status: 'waiting-approval', selectedText: 'Fix the build', summary: '' }]),
    getPendingInteractions: vi.fn(async () => pending),
    approveAgent: vi.fn(async () => {}),
    onChatEvent: vi.fn((_agentId: string, callback: (data: unknown) => void) => listen(callback)),
    ...Object.fromEntries([
      'onAgentStatusChanged', 'onAgentCompleted', 'onAgentApprovalNeeded', 'onAgentApprovalResolved', 'onAgentUserInputRequested',
      'onAgentUserInputResolved', 'onAgentElicitationRequested', 'onAgentElicitationResolved', 'onAgentSandboxBlocked', 'onAgentSandboxResolved',
    ].map(name => [name, vi.fn(listen)])),
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('whimAPI', api);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const onSelectAgent = vi.fn();
const render = (spaceId: string) => act(async () => root.render(
  <WorkerTiles spaceId={spaceId} selectedAgentId={null} onSelectAgent={onSelectAgent} />));
const button = (text: string) => [...host.querySelectorAll('button')].find(item => item.textContent!.includes(text));

it('stops listening for a canvas once another one is shown', async () => {
  await render('first');
  const count = listeners.size;
  await render('second');
  expect(listeners.size).toBe(count);
  api.listAgents.mockClear();
  await act(async () => [...listeners].forEach(callback => callback({ type: 'other' })));
  expect(api.listAgents.mock.calls.every(([spaceId]) => spaceId === 'second')).toBe(true);
  act(() => root.render(null));
  expect(listeners.size).toBe(0);
});

it('shows exactly what is being approved, also when it was asked before the canvas opened', async () => {
  pending.approvals.push({ agentId: 'a', requestId: 'r', permissionKind: 'shell', detail: 'rm -rf build' });
  await render('space');
  expect(host.textContent).toContain('rm -rf build');
  await act(async () => button('Approve')!.click());
  expect(api.approveAgent).toHaveBeenCalledWith('a', 'r', true);
  expect(button('Approve')).toBeUndefined();
  act(() => button('Fix the build')!.click());
  expect(onSelectAgent).toHaveBeenCalledWith('a');
});
