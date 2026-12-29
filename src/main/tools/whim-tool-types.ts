import type { AgentChatEvent } from '../../shared/types';
import type { AgentRegistry } from '../agents/agent-registry';
import type { InteractionBroker } from '../agents/interaction-broker';

/** What the tools that look at spaces and other workers need. */
export interface WhimToolContext {
  /** The agent using the tools. It may act on other workers, never on itself. */
  agentId: string;
  registry: Pick<AgentRegistry, 'get' | 'values'>;
  broker: Pick<InteractionBroker, 'pendingApprovals' | 'approveForAgent'>;
  getSpaces: () => Promise<Array<{
    id: string;
    description: string;
    body: string | null;
    status: string;
    folder: string | null;
  }>>;
  setYoloMode: (agentId: string, enabled: boolean) => Promise<{ ok: true } | { error: string }>;
  sendChatMessage: (agentId: string, prompt: string) => Promise<{ error?: string }>;
  /** The saved transcript of a worker, oldest first. */
  getTranscript: (agentId: string) => Promise<AgentChatEvent[]>;
}
