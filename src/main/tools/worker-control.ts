import type { PermissionRequest } from '@microsoft/copilot-sdk';
import { readableDetail } from '../permission-detail';
import type { WhimToolContext } from './whim-tool-types';

/** Tools with which one agent acts on another: what they change is what an agent may do. */
const WORKER_CONTROL_TOOLS = ['approve_whim_agent', 'set_yolo_whim_agent', 'send_whim_worker_message'] as const;

/** The worker-control tool a permission request is about, if any. */
export function workerControlTool(request: PermissionRequest): typeof WORKER_CONTROL_TOOLS[number] | undefined {
  return request.kind === 'custom-tool' ? WORKER_CONTROL_TOOLS.find(name => name === request.toolName) : undefined;
}

/**
 * What a worker-control request would do, in the user's terms: which worker, by
 * the text it was started with, and the exact operation being approved for it.
 */
export function describeWorkerControl(
  request: PermissionRequest,
  { registry, broker }: Pick<WhimToolContext, 'registry' | 'broker'>,
): { intention: string; detail?: string } | undefined {
  const tool = workerControlTool(request);
  if (!tool || request.kind !== 'custom-tool') return undefined;
  const { agent_id = '', request_id, enabled, message } = (request.args ?? {}) as {
    agent_id?: string; request_id?: string; enabled?: boolean; message?: string;
  };
  const title = registry.get(agent_id)?.selectedText.trim().split('\n')[0].slice(0, 80);
  const worker = title ? `the worker “${title}”` : 'a worker that is not running';
  switch (tool) {
    case 'approve_whim_agent':
      return {
        intention: `Approve this for ${worker}`,
        detail: broker.pendingApprovals(agent_id).find(approval => approval.requestId === request_id)?.detail
          ?? 'The worker is no longer waiting for this.',
      };
    case 'send_whim_worker_message':
      return { intention: `Send this message to ${worker}`, detail: readableDetail(message ?? '') };
    case 'set_yolo_whim_agent':
      return { intention: `Turn automatic approval ${enabled ? 'on' : 'off'} for ${worker}` };
  }
}
