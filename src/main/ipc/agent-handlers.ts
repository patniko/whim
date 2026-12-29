import { registerIpcHandler } from './registry';
import { isInitialized, getSpace } from '../storage';
import { getConfigValue } from '../config';
import * as path from 'path';
import { resolveCommentLaunchTarget } from '../services/comment-launch-target';

export function registerAgentHandlers(): void {
  registerIpcHandler('agent:launch', async (_event, spaceId: string, selectedText: string, anchor: any, options?: { repo?: string; model?: string }) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return { error: 'no_workspace' };

    const space = (await getSpace(spaceId));
    if (!space || !space.folder) return { error: 'space_not_found' };

    const { launchAgent } = await import('../agent-service');
    return (await launchAgent(spaceId, selectedText, anchor, workspace, space.folder, options));
  });

  registerIpcHandler('agent:launch-from-comment', async (_event, spaceId: string, commentBody: string, quotedText: string, anchor: any, personaHandle: string, threadId: string | null) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return { error: 'no_workspace' };

    const target = (await resolveCommentLaunchTarget(spaceId, workspace));
    if ('error' in target) return { error: target.error };

    const allPersonas = getConfigValue('personas') || [];
    const persona = allPersonas.find(p => p.handle === personaHandle);
    if (!persona) return { error: 'persona_not_found' };

    // Route to CCA (Copilot Coding Agent) if persona is configured for PR-based cloud execution
    if (persona.runLocation === 'cca') {
      const documentPath = target.documentPath ? path.relative(workspace, target.documentPath) : path.join(target.folder, 'canvas.md');
      const prompt = `${persona.instructions}\n\nDocument: ${documentPath}\nComment: "${commentBody}"\nOn text: "${quotedText}"`;
      const { launchTrackedCloudAgent } = await import('../cloud-agent-poller');
      return (await launchTrackedCloudAgent({
        spaceId: target.launchSpaceId,
        prompt,
        displayPrompt: commentBody,
        workspace,
        personaHandle: persona.handle,
        quotedText: quotedText || undefined,
        threadId,
      }));
    }

    const { launchCommentAgent } = await import('../agent-service');
    return (await launchCommentAgent(target.launchSpaceId, commentBody, quotedText, anchor, persona, threadId, workspace, target.folder, {
      documentPath: target.documentPath,
      documentDisplayName: target.documentDisplayName,
      documentLabel: target.documentLabel,
    }));
  });

  registerIpcHandler('agent:list', async (_event, spaceId: string) => {
    const { listAgents } = await import('../agent-service');
    return (await listAgents(spaceId));
  });

  registerIpcHandler('agent:approve', async (_event, agentId: string, requestId: string, approved: boolean) => {
    const { approveAgent } = await import('../agent-service');
    approveAgent(agentId, requestId, approved);
  });

  registerIpcHandler('agent:respond-user-input', async (_event, agentId: string, requestId: string, answer: string, wasFreeform: boolean) => {
    const { respondToUserInput } = await import('../agent-service');
    respondToUserInput(agentId, requestId, answer, wasFreeform);
  });

  registerIpcHandler('agent:respond-elicitation', async (_event, agentId: string, requestId: string, action: string, content?: Record<string, unknown>) => {
    const { respondToElicitation } = await import('../agent-service');
    respondToElicitation(agentId, requestId, action as 'accept' | 'decline' | 'cancel', content);
  });

  registerIpcHandler('agent:resolve-sandbox', async (_event, agentId: string, requestId: string, decision: string) => {
    if (decision !== 'allow-once' && decision !== 'allow-for-session' && decision !== 'disable') {
      return { error: 'invalid decision' };
    }
    const { resolveSandboxBlock } = await import('../agent-service');
    await resolveSandboxBlock(agentId, requestId, decision);
    return { ok: true };
  });

  registerIpcHandler('agent:disable-sandbox', async (_event, agentId: string) => {
    try {
      const { disableSandboxForSession } = await import('../agent-service');
      await disableSandboxForSession(agentId);
      return { ok: true };
    } catch (err: any) {
      return { error: err?.message ?? 'Failed to disable sandbox' };
    }
  });

  registerIpcHandler('agent:abort', async (_event, agentId: string) => {
    const { abortAgent } = await import('../agent-service');
    await abortAgent(agentId);
  });

  registerIpcHandler('agent:open-cli', async (_event, agentId: string) => {
    const { openAgentCli } = await import('../agent-service');
    return (await openAgentCli(agentId));
  });

  registerIpcHandler('agent:quick-launch', async (_event, prompt: string, personaHandle?: string) => {
    const workspace = getConfigValue('workspace');
    if (!workspace) return { error: 'no_workspace' };

    // Resolve persona (if any) before launching so cloud routing can be
    // applied appropriately.  Sandboxed personas are allowed: launchQuickAgent
    // applies their sandbox policy rooted at the workspace root, see
    // src/main/agents/sandbox-launch.ts.
    let persona: any = null;
    if (personaHandle) {
      const allPersonas = (getConfigValue('personas') as any[]) || [];
      persona = allPersonas.find(p => p.handle === personaHandle) || null;
      if (!persona) return { error: `Persona @${personaHandle} not found` };
    }

    if (persona && persona.runLocation === 'cca') {
      const fullPrompt = `${persona.instructions}\n\n${prompt}`;
      const { launchTrackedCloudAgent } = await import('../cloud-agent-poller');
      return (await launchTrackedCloudAgent({
        spaceId: null,
        prompt: fullPrompt,
        displayPrompt: prompt,
        workspace,
        personaHandle: persona.handle,
      }));
    }

    const { launchQuickAgent } = await import('../agent-service');
    return (await launchQuickAgent(prompt, workspace, persona ?? undefined));
  });

  registerIpcHandler('agent:launch-document', async (_event, spaceId: string, options?: { personaHandle?: string | null; promptOverride?: string }) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return { error: 'no_workspace' };

    const space = (await getSpace(spaceId));
    if (!space || !space.folder) return { error: 'space_not_found' };

    const { launchDocumentAgent } = await import('../agent-service');
    return (await launchDocumentAgent(spaceId, workspace, space.folder, options));
  });

  registerIpcHandler('agent:list-all', async () => {
    const { listAllAgents } = await import('../agent-service');
    return (await listAllAgents());
  });
  registerIpcHandler('agent:list-page', async (_event, request) => {
    const { listAgentsPage } = await import('../agent-service');
    return listAgentsPage(request);
  });
  registerIpcHandler('agent:pending-interactions', async () => {
    const { listPendingInteractions } = await import('../agent-service');
    return listPendingInteractions();
  });
  registerIpcHandler('agent:get', async (_event, agentId) => {
    const { getAgentDetail } = await import('../agent-service');
    return getAgentDetail(agentId);
  });
  registerIpcHandler('agent:history-page', async (_event, agentId, request) => {
    const { getAgentHistoryPage } = await import('../agent-service');
    return getAgentHistoryPage(agentId, request);
  });

  registerIpcHandler('agent:delete-session', async (_event, agentId: string) => {
    const { deleteAgent } = await import('../agent-service');
    await deleteAgent(agentId);
    return { ok: true };
  });

  registerIpcHandler('agent:set-yolo', async (_event, agentId: string, enabled: boolean) => {
    const { setAgentYolo } = await import('../agent-service');
    return (await setAgentYolo(agentId, enabled));
  });

  // ── Remote control ──────────────────────────────────────
  registerIpcHandler('agent:enable-remote', async (_event, agentId: string) => {
    const { enableRemoteControl } = await import('../agent-service');
    return enableRemoteControl(agentId);
  });

  registerIpcHandler('agent:disable-remote', async (_event, agentId: string) => {
    const { disableRemoteControl } = await import('../agent-service');
    return disableRemoteControl(agentId);
  });

  registerIpcHandler('agent:get-remote-state', async (_event, agentId: string) => {
    const { getRemoteState } = await import('../agent-service');
    return getRemoteState(agentId);
  });

  registerIpcHandler('agent:reset-remote', async (_event, agentId: string) => {
    const { resetRemoteControl } = await import('../agent-service');
    return resetRemoteControl(agentId);
  });

  // ── App-level remote ──────────────────────────────────────
  registerIpcHandler('app:set-remote', async (_event, enabled: boolean) => {
    const { setAppRemote } = await import('../agent-service');
    return (await setAppRemote(enabled));
  });

  registerIpcHandler('app:get-remote-status', async () => {
    const { getAppRemoteStatus } = await import('../agent-service');
    return getAppRemoteStatus();
  });

  // ── Cloud agent launch ────────────────────────────────────
  registerIpcHandler('agent:launch-cloud', async (_event, spaceId: string, prompt: string) => {
    const workspace = getConfigValue('workspace');
    if (!workspace) return { error: 'no_workspace' };

    const { launchTrackedCloudAgent } = await import('../cloud-agent-poller');
    return (await launchTrackedCloudAgent({
      spaceId: spaceId || null,
      prompt,
      workspace,
    }));
  });

  registerIpcHandler('agent:cloud-status', async (_event, agentId: string) => {
    const { getCloudJobPollResult } = await import('../cloud-agent-poller');
    return getCloudJobPollResult(agentId) || { status: 'unknown' };
  });

  // ── CLI session launch ──────────────────────────────────
  registerIpcHandler('cli:launch-session', async () => {
    const workspace = getConfigValue('workspace');
    if (!workspace) return { error: 'no_workspace' };

    const { launchCliSession } = await import('../agent-service');
    return (await launchCliSession(workspace));
  });

  // ── Agent history ───────────────────────────────────────
  registerIpcHandler('agent:get-history', async (_event, agentId: string) => {
    const { getAgentHistory } = await import('../agent-service');
    return (await getAgentHistory(agentId));
  });

  registerIpcHandler('agent:get-working-dir', async (_event, agentId: string) => {
    const { getAgentSession } = await import('../storage');
    const session = await getAgentSession(agentId);
    return session?.working_dir ?? null;
  });

}
