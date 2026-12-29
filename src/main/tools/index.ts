import type { Tool } from '@microsoft/copilot-sdk';
import type { AgentRecord } from '../agents/agent-registry';
import type { InteractionBroker } from '../agents/interaction-broker';
import { createApproveAgentTool } from './approve-agent';
import { createAskUserTool } from './ask-user';
import { createGetWorkerInfoTool } from './get-worker-info';
import { createListSpacesTool } from './list-spaces';
import { createListWorkersTool } from './list-workers';
import { createSendWorkerMessageTool } from './send-worker-message';
import { createSetYoloAgentTool } from './set-yolo-agent';
import { webFetchTool } from './web-fetch';
import type { WhimToolContext } from './whim-tool-types';

/**
 * The tools whim adds to an agent's session. `workspace` is given to agents
 * that look after the whole workspace. A sandboxed agent never gets it: acting
 * through workers that have no sandbox would be a way out of its own.
 */
export function getCustomTools(
  record: AgentRecord,
  broker: InteractionBroker,
  workspace?: Omit<WhimToolContext, 'agentId' | 'broker'>,
): Tool<any>[] {
  const tools: Tool<any>[] = [createAskUserTool(record, broker)];
  if (!record.sandbox || record.sandbox.policy.allowWebFetch) tools.push(webFetchTool);
  if (workspace && !record.sandbox) {
    const context: WhimToolContext = { ...workspace, agentId: record.agentId, broker };
    tools.push(
      createListSpacesTool(context),
      createListWorkersTool(context),
      createGetWorkerInfoTool(context),
      createApproveAgentTool(context),
      createSetYoloAgentTool(context),
      createSendWorkerMessageTool(context),
    );
  }
  return tools;
}
