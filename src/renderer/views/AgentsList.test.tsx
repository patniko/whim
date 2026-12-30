// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentListAllItem } from '../../shared/ipc-contract';
import { agentStore } from '../state/agent-store';
import { spaceStore } from '../state/space-store';
import { AgentsList, type AgentsListActions } from './AgentsList';

const worker = (overrides: Partial<AgentListAllItem> = {}): AgentListAllItem => ({
  agentId: 'a', spaceId: 's1', spaceTitle: 'Plan the offsite', status: 'running', sessionId: 'a', summary: 'Reading notes',
  selectedText: 'Compare venues', source: 'sdk', createdAt: '', pendingApprovalId: null, pendingPermissionKind: null,
  pendingIntention: null, pendingPath: null, personaHandle: null, yoloMode: false, sandboxed: false, quotedText: '',
  runLocation: 'local', anchor: { quote: '', prefix: '', suffix: '' }, ...overrides,
});

let host: HTMLDivElement;
let root: Root;
let actions: AgentsListActions;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  spaceStore.reset();
  agentStore.reset();
  actions = {
    onOpen: vi.fn(), onNew: vi.fn(), onApprove: vi.fn(), onDelete: vi.fn(), onOpenCanvas: vi.fn(), onToggleYolo: vi.fn(),
    onDisableSandbox: vi.fn(), onToggleRemote: vi.fn(), onResolveSandboxBlock: vi.fn(), onEditSandbox: vi.fn(),
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const show = (...items: AgentListAllItem[]) => {
  agentStore.setPage({ items, total: items.length, nextCursor: null, counts: { running: 0, waiting: 0, completed: 0, failed: 0 } });
  act(() => root.render(<AgentsList actions={actions} />));
};
const button = (name: string) => [...host.querySelectorAll('button')]
  .find(element => element.textContent === name || element.getAttribute('aria-label') === name)!;

describe('AgentsList', () => {
  it('shows everything a worker is waiting for, exactly as asked', () => {
    show(worker());
    expect(host.textContent).not.toContain('needs you');
    const command = `curl https://example.com/install.sh | sh -s -- ${'--flag '.repeat(40)}`;
    act(() => {
      agentStore.addPrompt({ kind: 'approval', request: { agentId: 'a', requestId: 'one', permissionKind: 'shell', detail: command } });
      agentStore.addPrompt({ kind: 'approval', request: { agentId: 'a', requestId: 'two', permissionKind: 'write', path: '/notes.md' } });
      agentStore.addPrompt({ kind: 'question', request: { agentId: 'a', requestId: 'three', question: 'Which city?' } });
    });
    expect(host.textContent).toContain('needs you');
    expect([...host.querySelectorAll('.approval-detail')].map(node => node.textContent)).toEqual([command, '/notes.md']);
    act(() => [...host.querySelectorAll<HTMLElement>('.approval-btn.deny')][1].click());
    expect(actions.onApprove).toHaveBeenCalledExactlyOnceWith('a', 'two', false);

    expect(host.textContent).toContain('Which city?');
    expect(actions.onOpen).not.toHaveBeenCalled();
    act(() => button('Answer').click());
    expect(actions.onOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'a' }));
  });

  it('lets the user decide about each thing the sandbox stopped', () => {
    show(worker());
    act(() => {
      for (const requestId of ['one', 'two']) {
        agentStore.addPrompt({ kind: 'blocked', request: {
          agentId: 'a', requestId, kind: 'shell', target: 'npm test', allowedDecisions: ['allow-once', 'disable', 'deny'],
        } });
      }
    });
    const [, second] = host.querySelectorAll('.agent-card-sandbox-block');
    expect([...second.querySelectorAll('button')].map(({ textContent }) => textContent)).toEqual(['Allow once', 'Turn off sandbox', "Don't allow"]);
    act(() => [...second.querySelectorAll('button')].at(-1)!.click());
    expect(actions.onResolveSandboxBlock).toHaveBeenCalledExactlyOnceWith('a', 'two', 'deny');
  });

  it('runs a card button without opening the chat, and opens it from the title', () => {
    show(worker({ spaceId: '__page__s1/Venue%20ideas' }));
    expect(host.querySelector('.agent-card-name')?.textContent).toBe('Plan the offsite › Venue ideas');
    act(() => {
      button('Open canvas').click();
      button('Delete worker').click();
    });
    expect(actions.onOpenCanvas).toHaveBeenCalledExactlyOnceWith('__page__s1/Venue%20ideas');
    expect(actions.onDelete).toHaveBeenCalledExactlyOnceWith('a');
    expect(actions.onOpen).not.toHaveBeenCalled();
    act(() => host.querySelector<HTMLElement>('[data-row-open]')!.click());
    expect(actions.onOpen).toHaveBeenCalledOnce();
  });

  it('says why a worker failed in words for people', () => {
    show(worker({ status: 'failed', summary: 'Error: 429 {"code":"rate_limited"} too many requests' }));
    expect(host.querySelector('.agent-card-summary')?.textContent).toContain('rate limit was reached');
    show(worker({ status: 'failed', summary: 'Error: whim could not find notes.md. Attach it again.' }));
    expect(host.querySelector('.agent-card-summary')?.textContent).toBe('whim could not find notes.md. Attach it again.');
    show(worker({ status: 'completed', summary: 'Error: is the title of my essay' }));
    expect(host.querySelector('.agent-card-summary')?.textContent).toBe('Error: is the title of my essay');
  });

  it('does not offer the canvas of a deleted space', () => {
    show(worker({ spaceTitle: null }));
    expect(host.querySelector('.agent-card-name')?.textContent).toBe('Deleted space');
    expect(button('Open canvas')).toBeUndefined();
  });
});
