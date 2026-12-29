import { defineTool } from '@microsoft/copilot-sdk';
import type { AgentChatEvent } from '../../shared/types';
import { truncate } from '../agents/agent-registry';
import type { WhimToolContext } from './whim-tool-types';

interface GetWorkerInfoArgs {
  agent_id: string;
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

function describe({ type, payload }: AgentChatEvent): { type: string; summary: string } | null {
  if (type !== 'assistant.message' && type !== 'tool.execution_start') return null;
  const data = JSON.parse(payload);
  // What its sub-agents do is not the worker's own activity.
  if (data.agentId) return null;
  return type === 'assistant.message'
    ? { type, summary: truncate(data.content || 'Assistant responded', 200) }
    : { type: 'tool_call', summary: `Called ${data.toolName}` };
}

export function createGetWorkerInfoTool(ctx: WhimToolContext) {
  return defineTool<GetWorkerInfoArgs>('get_whim_worker_info', {
    description:
      'Get detailed information about a specific agent worker, including its original goal, current status, pending approvals, and recent activity summary.',
    parameters: {
      type: 'object',
      properties: {
        agent_id: {
          type: 'string',
          description: 'The ID of the agent worker to inspect.',
        },
      },
      required: ['agent_id'],
    },
    skipPermission: true,
    handler: async (args: GetWorkerInfoArgs): Promise<string> => {
      try {
        const agent = ctx.registry.get(args.agent_id);
        if (!agent) {
          return json({ error: `There is no worker ${args.agent_id}.` });
        }

        const pendingApprovals = ctx.broker.pendingApprovals(args.agent_id)
          .map(({ requestId, permissionKind, intention, detail }) => ({ requestId, permissionKind, intention, detail }));
        const transcript = await ctx.getTranscript(args.agent_id);

        return json({
          agentId: agent.agentId,
          spaceId: agent.spaceId,
          status: agent.status,
          originalGoal: agent.selectedText,
          summary: agent.summary,
          yoloMode: agent.yoloMode ?? false,
          remote: agent.remote ?? { enabled: false, remoteSteerable: false },
          pendingApprovals,
          recentActivity: transcript.map(describe).filter(event => event !== null).slice(-5),
        });
      } catch (err: any) {
        return json({ error: err?.message || 'Failed to get worker info' });
      }
    },
  });
}
