import { describe, expect, it } from 'vitest';
import { applyPromptEvent, pendingPrompts, promptDetail, promptTitle, type Prompt } from './interactions';

const approval = {
  agentId: 'a1', requestId: 'r1', permissionKind: 'shell', intention: 'Clean up', detail: 'rm -rf build && npm run build',
};

describe('prompts', () => {
  it('starts from everything workers were already waiting for', () => {
    const prompts = pendingPrompts({
      approvals: [approval],
      userInputs: [{ agentId: 'a1', requestId: 'r2', question: 'Which branch?' }],
      elicitations: [{ agentId: 'a2', requestId: 'r3', message: 'Sign in', mode: 'url', url: 'https://example.com' }],
      sandboxBlocks: [{ agentId: 'a2', requestId: 'r4', source: 'permission', kind: 'write', target: '/etc/hosts' }],
    });
    expect(prompts.map((prompt) => [prompt.type, promptTitle(prompt), promptDetail(prompt)])).toEqual([
      ['approval', 'Allow a worker to run a command?', 'rm -rf build && npm run build'],
      ['question', 'A worker has a question', 'Which branch?'],
      ['input', 'A worker needs your input', 'Sign in'],
      ['sandbox', 'The sandbox stopped a worker that tried to change a file', '/etc/hosts'],
    ]);
  });

  it('follows prompts as they are raised and answered', () => {
    let prompts: Prompt[] = applyPromptEvent([], 'agent:approval-needed', approval);
    prompts = applyPromptEvent(prompts, 'agent:user-input-requested', { agentId: 'a1', requestId: 'r2', question: 'q' });
    // An event that is delivered again replaces its prompt.
    prompts = applyPromptEvent(prompts, 'agent:approval-needed', approval);
    expect(prompts.map((prompt) => prompt.requestId)).toEqual(['r2', 'r1']);

    prompts = applyPromptEvent(prompts, 'agent:approval-resolved', { agentId: 'a1', requestId: 'r1', approved: false });
    expect(prompts.map((prompt) => prompt.requestId)).toEqual(['r2']);
    expect(applyPromptEvent(prompts, 'agent:sandbox-resolved', { requestId: 'other' })).toBe(prompts);
    expect(applyPromptEvent(prompts, 'agent:status-changed', { agentId: 'a1' })).toBe(prompts);
  });

  it('falls back to the path or purpose when whim gives no detail', () => {
    expect(promptDetail({ type: 'approval', ...approval, detail: undefined, path: '/repo/a.ts' })).toBe('/repo/a.ts');
    expect(promptDetail({ type: 'approval', ...approval, detail: undefined })).toBe('Clean up');
  });
});
