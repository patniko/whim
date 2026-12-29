import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentListAllItem, AgentPendingInteractions } from '../../shared/ipc-contract';
import { agentStore, WORKER_PREVIEW_STEPS, type AgentPrompt } from './agent-store';

function agent(agentId: string, spaceId = 'space'): AgentListAllItem {
  return {
    agentId, spaceId, sessionId: agentId, status: 'running', summary: '', selectedText: '', quotedText: '',
    anchor: { quote: '', prefix: '', suffix: '' }, createdAt: '', pendingApprovalId: null, pendingPermissionKind: null,
    pendingIntention: null, pendingPath: null, source: 'sdk', personaHandle: null, yoloMode: false,
    sandboxed: false, runLocation: 'local',
  };
}
const page = (items: AgentListAllItem[]) => ({
  items, total: items.length, nextCursor: null, counts: { running: 0, waiting: 0, completed: 0, failed: 0 },
});
const approval = (agentId: string, requestId: string): AgentPrompt =>
  ({ kind: 'approval', request: { agentId, requestId, permissionKind: 'write' } });
const waiting = () => Object.fromEntries([...agentStore.getState().prompts]
  .map(([id, prompts]) => [id, prompts.map(({ request }) => request.requestId)]));

describe('agentStore', () => {
  beforeEach(() => agentStore.reset());

  it('keeps every prompt a worker is waiting on, and ends only the one answered', () => {
    agentStore.addPrompt(approval('a', 'one'));
    agentStore.addPrompt(approval('a', 'two'));
    agentStore.addPrompt(approval('b', 'three'));
    agentStore.addPrompt(approval('a', 'one'));
    agentStore.removePrompt('a', 'one');
    expect(waiting()).toEqual({ a: ['two'], b: ['three'] });
    agentStore.removePrompt('a', 'two');
    expect(waiting()).toEqual({ b: ['three'] });
  });

  it('replaces prompts with what main says is waiting, and says nothing if that is the same', () => {
    agentStore.addPrompt(approval('gone', 'old'));
    const pending: AgentPendingInteractions = {
      approvals: [{ agentId: 'a', requestId: 'approve', permissionKind: 'shell', detail: 'rm -r build' }],
      userInputs: [{ agentId: 'a', requestId: 'ask', question: 'Which branch?' }],
      elicitations: [{ agentId: 'b', requestId: 'form', message: 'Sign in' }],
      sandboxBlocks: [{ agentId: 'c', requestId: 'block', source: 'permission', kind: 'write', target: '/etc' }],
    };
    agentStore.setPrompts(pending);
    expect(waiting()).toEqual({ a: ['approve', 'ask'], b: ['form'], c: ['block'] });

    const listener = vi.fn();
    const stop = agentStore.subscribe(listener);
    agentStore.setPrompts(structuredClone(pending));
    expect(listener).not.toHaveBeenCalled();
    stop();
  });

  it('updates a step in place and keeps only the latest few', () => {
    agentStore.setPage(page([agent('a')]));
    agentStore.putStep('a', { toolCallId: 'first', label: 'Reading', status: 'running' });
    agentStore.putStep('a', { toolCallId: 'first', label: 'Reading', status: 'done' });
    expect(agentStore.getState().steps.get('a')).toEqual([{ toolCallId: 'first', label: 'Reading', status: 'done' }]);
    for (let n = 0; n < 20; n++) agentStore.putStep('a', { toolCallId: String(n), label: 'Step', status: 'running' });
    expect(agentStore.getState().steps.get('a')).toHaveLength(WORKER_PREVIEW_STEPS);
  });

  it('drops steps for workers off the page but keeps what they are waiting for', () => {
    agentStore.putStep('old', { toolCallId: '1', label: 'Reading', status: 'running' });
    agentStore.addPrompt(approval('old', 'pending'));
    agentStore.setPage(page([agent('new')]));
    expect(agentStore.getState().steps.has('old')).toBe(false);
    expect(waiting()).toEqual({ old: ['pending'] });
  });

  it('forgets remote control once it is off', () => {
    agentStore.setRemoteState('a', { enabled: true, url: 'https://example.com' });
    expect(agentStore.getState().remoteState.get('a')?.url).toBe('https://example.com');
    agentStore.setRemoteState('a', { enabled: false });
    expect(agentStore.getState().remoteState.has('a')).toBe(false);
  });

  it('groups workers by space, leaving out the ones without one', () => {
    agentStore.setPage(page([agent('a', 's1'), agent('b', 's2'), agent('c', 's1'), agent('d', '__workspace__')]));
    const groups = [...agentStore.getAgentsBySpace()].map(([id, agents]) => [id, agents.map(({ agentId }) => agentId)]);
    expect(groups).toEqual([['s1', ['a', 'c']], ['s2', ['b']]]);
  });

  it('recognizes only the latest request', () => {
    const first = agentStore.nextRequestId();
    const second = agentStore.nextRequestId();
    expect(agentStore.isCurrentRequest(first)).toBe(false);
    expect(agentStore.isCurrentRequest(second)).toBe(true);
    agentStore.updateAgent('a', { status: 'completed' });
    expect(agentStore.isCurrentRequest(second)).toBe(false);
  });
});
