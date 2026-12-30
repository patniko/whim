import { defineTool } from '@microsoft/copilot-sdk';
import type { WhimToolContext } from './whim-tool-types';

interface ApproveAgentArgs {
  agent_id: string;
  request_id: string;
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

export function createApproveAgentTool(ctx: WhimToolContext) {
  return defineTool<ApproveAgentArgs>('approve_whim_agent', {
    description:
      'Approve one permission request that another worker is waiting for. Use get_whim_worker_info to see what each request would do. You cannot approve your own requests.',
    parameters: {
      type: 'object',
      properties: {
        agent_id: {
          type: 'string',
          description: 'The ID of the worker that is waiting.',
        },
        request_id: {
          type: 'string',
          description: 'The ID of the pending request to approve.',
        },
      },
      required: ['agent_id', 'request_id'],
    },
    handler: async ({ agent_id, request_id }: ApproveAgentArgs): Promise<string> => {
      if (agent_id === ctx.agentId) return json({ error: 'You cannot approve your own requests. Only the user can.' });
      if (!ctx.broker.pendingApprovals(agent_id).some(approval => approval.requestId === request_id)) {
        return json({ error: `Worker ${agent_id} is not waiting for request ${request_id}` });
      }
      ctx.broker.approveForAgent(agent_id, request_id);
      return json({ agentId: agent_id, approved: request_id });
    },
  });
}
