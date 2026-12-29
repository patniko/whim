import { randomUUID } from 'crypto';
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
import { createWebFetchTool } from './web-fetch';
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
  if (!record.sandbox || record.sandbox.policy.allowWebFetch) {
    tools.push(createWebFetchTool(url => mayFetchLocally(url, record, broker)));
  }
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

/** Whether an agent may open a page on the user's own computer or network. */
async function mayFetchLocally(url: string, record: AgentRecord, broker: InteractionBroker): Promise<boolean> {
  if (record.sandbox?.state === 'on' && !record.sandbox.policy.allowLocalNetwork) return false;
  const { refused } = record;
  const decision = await broker.requestPermission(
    record, { kind: 'url', url, intention: 'Open a page on your own computer or network' }, { requestId: randomUUID() });
  // Unlike other refusals, this one doesn't end the agent's turn.
  record.refused = refused;
  return (decision.kind === 'attributed' ? decision.result : decision).kind === 'approve-once';
}
