import type { AgentListAllItem, AgentPendingInteractions } from '../../shared/ipc-contract';
import type { AgentPage } from '../../shared/paging';
import { equalPayload, reconcileByKey } from './reconcile';

/** Something a worker can't go on without. The payloads are main's own. */
export type AgentPrompt =
  | { kind: 'approval'; request: AgentPendingInteractions['approvals'][number] }
  | { kind: 'question'; request: AgentPendingInteractions['userInputs'][number] }
  | { kind: 'form'; request: AgentPendingInteractions['elicitations'][number] }
  | { kind: 'blocked'; request: AgentPendingInteractions['sandboxBlocks'][number] };

export interface AgentStep {
  toolCallId: string;
  label: string;
  status: 'running' | 'done' | 'failed';
}

export interface AgentRemoteInfo {
  enabled: boolean;
  url?: string;
}

export interface AgentState {
  agents: AgentListAllItem[];
  page: (AgentPage & { trail?: string[] }) | null;
  /** The last read failed, so what is shown may be missing or out of date. */
  failed: boolean;
  /** What each worker is waiting for, oldest first. No entry means nothing. */
  prompts: Map<string, AgentPrompt[]>;
  steps: Map<string, AgentStep[]>;
  remoteState: Map<string, AgentRemoteInfo>;
}

type Listener = () => void;
export const WORKER_PREVIEW_STEPS = 6;

const initialState = (): AgentState => ({
  agents: [], page: null, failed: false, prompts: new Map(), steps: new Map(), remoteState: new Map(),
});

function promptsByAgent(prompts: AgentPrompt[]): Map<string, AgentPrompt[]> {
  const byAgent = new Map<string, AgentPrompt[]>();
  for (const prompt of prompts) {
    const { agentId } = prompt.request;
    byAgent.set(agentId, [...(byAgent.get(agentId) ?? []), prompt]);
  }
  return byAgent;
}

class AgentStore {
  private state: AgentState = initialState();
  private listeners: Set<Listener> = new Set();
  private requestCounter = 0;
  private latestRequestId = 0;

  getState(): Readonly<AgentState> {
    return this.state;
  }

  setPage(page: NonNullable<AgentState['page']>): void {
    const agents = reconcileByKey(this.state.agents, page.items, agent => agent.agentId);
    page = { ...page, items: agents };
    if (agents === this.state.agents && !this.state.failed && equalPayload(page, this.state.page)) return;
    const visible = new Set(agents.map(agent => agent.agentId));
    const steps = new Map([...this.state.steps].filter(([id]) => visible.has(id)));
    this.update({ page, agents, steps, failed: false });
  }

  setFailed(): void {
    this.update({ failed: true });
  }

  reset(): void {
    this.nextRequestId();
    this.update(initialState());
  }

  // -- Prompts ---------------------------------------------------------------

  /** Replace every prompt with what main says is still waiting. */
  setPrompts(pending: AgentPendingInteractions): void {
    const prompts = promptsByAgent([
      ...pending.approvals.map(request => ({ kind: 'approval' as const, request })),
      ...pending.userInputs.map(request => ({ kind: 'question' as const, request })),
      ...pending.elicitations.map(request => ({ kind: 'form' as const, request })),
      ...pending.sandboxBlocks.map(request => ({ kind: 'blocked' as const, request })),
    ]);
    if (!equalPayload([...prompts], [...this.state.prompts])) this.update({ prompts });
  }

  addPrompt(prompt: AgentPrompt): void {
    const { agentId, requestId } = prompt.request;
    const others = (this.state.prompts.get(agentId) ?? []).filter(({ request }) => request.requestId !== requestId);
    this.update({ prompts: new Map(this.state.prompts).set(agentId, [...others, prompt]) });
  }

  removePrompt(agentId: string, requestId: string): void {
    const waiting = this.state.prompts.get(agentId);
    const left = waiting?.filter(({ request }) => request.requestId !== requestId);
    if (!left || left.length === waiting!.length) return;
    const prompts = new Map(this.state.prompts);
    if (left.length > 0) prompts.set(agentId, left);
    else prompts.delete(agentId);
    this.update({ prompts });
  }

  /** A worker that has ended can't be answered. */
  clearPrompts(agentId: string): void {
    if (!this.state.prompts.has(agentId)) return;
    const prompts = new Map(this.state.prompts);
    prompts.delete(agentId);
    this.update({ prompts });
  }

  // -- Steps -----------------------------------------------------------------

  /** Add a step to a worker's latest ones, or update the one already there. */
  putStep(agentId: string, step: AgentStep): void {
    const steps = this.state.steps.get(agentId) ?? [];
    const next = steps.some(({ toolCallId }) => toolCallId === step.toolCallId)
      ? steps.map(old => old.toolCallId === step.toolCallId ? step : old)
      : [...steps, step].slice(-WORKER_PREVIEW_STEPS);
    this.update({ steps: new Map(this.state.steps).set(agentId, next) });
  }

  // -- Remote control --------------------------------------------------------

  setRemoteState(agentId: string, info: AgentRemoteInfo | null): void {
    if (info?.enabled ? equalPayload(this.state.remoteState.get(agentId), info) : !this.state.remoteState.has(agentId)) return;
    const remoteState = new Map(this.state.remoteState);
    if (info?.enabled) remoteState.set(agentId, info);
    else remoteState.delete(agentId);
    this.update({ remoteState });
  }

  /** Reserve a new request id. Latest reservation wins. */
  nextRequestId(): number {
    this.requestCounter += 1;
    this.latestRequestId = this.requestCounter;
    return this.latestRequestId;
  }

  /** True if the given id is still the latest reserved id. */
  isCurrentRequest(id: number): boolean {
    return id === this.latestRequestId;
  }

  updateAgent(agentId: string, updates: Partial<AgentListAllItem>): void {
    this.nextRequestId();
    const index = this.state.agents.findIndex(agent => agent.agentId === agentId);
    // A new agent may not be in the initial snapshot yet; the bridge schedules
    // hydration rather than inventing the rest of its metadata.
    if (index < 0) return;
    const agent = { ...this.state.agents[index], ...updates };
    if (equalPayload(agent, this.state.agents[index])) return;
    const agents = this.state.agents.slice();
    agents[index] = agent;
    this.update({ agents });
  }

  getAgent(agentId: string): AgentListAllItem | undefined {
    return this.state.agents.find(agent => agent.agentId === agentId);
  }

  /** Subscribe to state changes. Returns an unsubscribe function (useSyncExternalStore-compatible). */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Group agents by spaceId (skipping the workspace-level pseudo space). */
  getAgentsBySpace(): Map<string, AgentListAllItem[]> {
    const map = new Map<string, AgentListAllItem[]>();
    for (const agent of this.state.agents) {
      if (!agent.spaceId || agent.spaceId === '__workspace__') continue;
      const list = map.get(agent.spaceId);
      if (list) list.push(agent);
      else map.set(agent.spaceId, [agent]);
    }
    return map;
  }

  private update(changes: Partial<AgentState>): void {
    this.state = { ...this.state, ...changes };
    for (const listener of this.listeners) listener();
  }
}

export const agentStore = new AgentStore();
