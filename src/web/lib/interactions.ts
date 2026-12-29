import type { AgentPendingInteractions, IpcEvents } from '../../shared/ipc-contract';

/** Something a worker is waiting for the user to answer, in the shape of the event that announced it. */
export type Prompt =
  | ({ type: 'approval' } & IpcEvents['agent:approval-needed'])
  | ({ type: 'question' } & IpcEvents['agent:user-input-requested'])
  | ({ type: 'input' } & IpcEvents['agent:elicitation-requested'])
  | ({ type: 'sandbox' } & IpcEvents['agent:sandbox-blocked']);

const RAISED: Record<string, Prompt['type']> = {
  'agent:approval-needed': 'approval',
  'agent:user-input-requested': 'question',
  'agent:elicitation-requested': 'input',
  'agent:sandbox-blocked': 'sandbox',
};

const RESOLVED = new Set([
  'agent:approval-resolved', 'agent:user-input-resolved', 'agent:elicitation-resolved', 'agent:sandbox-resolved',
]);

/** The prompt an event announces, or null when it is about something else. */
export function promptFromEvent(channel: string, payload: unknown): Prompt | null {
  const type = RAISED[channel];
  return type ? { ...(payload as object), type } as Prompt : null;
}

/** Everything workers were waiting for when whim was asked. */
export function pendingPrompts(pending: AgentPendingInteractions): Prompt[] {
  return [
    ...pending.approvals.map((prompt) => ({ ...prompt, type: 'approval' as const })),
    ...pending.userInputs.map((prompt) => ({ ...prompt, type: 'question' as const })),
    ...pending.elicitations.map((prompt) => ({ ...prompt, type: 'input' as const })),
    ...pending.sandboxBlocks.map((prompt) => ({ ...prompt, type: 'sandbox' as const })),
  ];
}

/** Bring the list up to date with one event. Returns the same list when nothing changed. */
export function applyPromptEvent(prompts: Prompt[], channel: string, payload: unknown): Prompt[] {
  const raised = promptFromEvent(channel, payload);
  if (!raised && !RESOLVED.has(channel)) return prompts;
  const { requestId } = payload as { requestId: string };
  const others = prompts.filter((prompt) => prompt.requestId !== requestId);
  if (raised) return [...others, raised];
  return others.length === prompts.length ? prompts : others;
}

const ACTIONS: Record<string, string> = {
  shell: 'run a command',
  write: 'change a file',
  read: 'read a file',
  url: 'open a web page',
  'web-fetch': 'open a web page',
  mcp: 'use a connected tool',
};

/** One line that says what is wanted. The prompt's own text says exactly what it is about. */
export function promptTitle(prompt: Prompt): string {
  switch (prompt.type) {
    case 'question':
      return 'A worker has a question';
    case 'input': {
      // The runtime names itself with underscores. Anything else is a tool the user added.
      const source = prompt.elicitationSource;
      return source && !source.startsWith('__') ? `${source} needs your input` : 'A worker needs your input';
    }
    case 'approval':
      return `Allow a worker to ${ACTIONS[prompt.permissionKind] ?? 'continue'}?`;
    case 'sandbox':
      return `The sandbox stopped a worker that tried to ${ACTIONS[prompt.kind]}`;
  }
}

/** Exactly what a prompt is about, such as the full command. */
export function promptDetail(prompt: Prompt): string {
  switch (prompt.type) {
    case 'question': return prompt.question;
    case 'input': return prompt.message;
    case 'approval': return prompt.detail ?? prompt.path ?? prompt.intention ?? '';
    case 'sandbox': return prompt.target;
  }
}
