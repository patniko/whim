import { registerIpcHandler } from './registry';

export function registerChatHandlers(): void {
  registerIpcHandler('chat:send-message', async (_event, agentId: string, prompt: string, attachments?: Array<{ type: 'file'; path: string; displayName?: string }>) => {
    const { sendChatMessage } = await import('../agent-service');
    return (await sendChatMessage(agentId, prompt, attachments));
  });

  registerIpcHandler('chat:set-model', async (_event, agentId: string, model: string) => {
    const { setAgentModel } = await import('../agent-service');
    return (await setAgentModel(agentId, model));
  });

  // ── Sub-agents ─────────────────────────────────────────
  registerIpcHandler('subagent:read', async (_event, parentAgentId: string, agentId: string) => {
    const { subagentTracker } = await import('../agent-service');
    return subagentTracker.readSubagent(parentAgentId, agentId);
  });

  registerIpcHandler('subagent:write', async (_event, parentAgentId: string, agentId: string, message: string) => {
    const { messageSubagent } = await import('../agent-service');
    return messageSubagent(parentAgentId, agentId, message);
  });

  registerIpcHandler('subagent:cancel', async (_event, parentAgentId: string, agentId: string) => {
    const { cancelSubagent } = await import('../agent-service');
    return cancelSubagent(parentAgentId, agentId);
  });
}
