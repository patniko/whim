import * as path from 'path';
import type { IpcCommands } from '../../shared/ipc-contract';
import { registerIpcHandler } from './registry';
import { isInitialized, getSpace } from '../storage';
import { getConfigValue } from '../config';
import { findPersona } from '../agents/session-config';
import { resolveCommentLaunchTarget } from '../services/comment-launch-target';
import { resolveSpaceFolder } from '../workspace';

type QuickLaunchOptions = NonNullable<IpcCommands['agent:quick-launch']['args'][2]>;

export function registerAgentHandlers(): void {
  registerIpcHandler('agent:launch-from-comment', async (_event, spaceId: string, commentBody: string, quotedText: string, anchor: any, personaHandle: string, threadId: string | null) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return { error: 'no_workspace' };

    const target = (await resolveCommentLaunchTarget(spaceId, workspace));
    if ('error' in target) return { error: target.error };

    const persona = findPersona(personaHandle);
    if (!persona) return { error: `There is no agent @${personaHandle}.` };

    if (persona.runLocation === 'cca') {
      const documentPath = target.documentPath ?? path.join(resolveSpaceFolder(workspace, target.folder), 'canvas.md');
      const { launchTrackedCloudAgent, quoteDocument } = await import('../cloud-agent-poller');
      return (await launchTrackedCloudAgent({
        spaceId: target.launchSpaceId,
        prompt: `${persona.instructions}\n\nComment: "${commentBody}"\nOn text: "${quotedText}"\n\n${quoteDocument(workspace, documentPath)}`,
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
    if (decision !== 'allow-once' && decision !== 'allow-for-session' && decision !== 'disable' && decision !== 'deny') {
      return { error: 'invalid decision' };
    }
    const { resolveSandboxBlock } = await import('../agent-service');
    return resolveSandboxBlock(agentId, requestId, decision);
  });

  registerIpcHandler('agent:disable-sandbox', async (_event, agentId: string) => {
    const { disableSandboxForSession } = await import('../agent-service');
    return disableSandboxForSession(agentId);
  });

  registerIpcHandler('agent:abort', async (_event, agentId: string) => {
    const { abortAgent } = await import('../agent-service');
    await abortAgent(agentId);
  });

  registerIpcHandler('agent:open-cli', async (_event, agentId: string) => {
    const { openAgentCli } = await import('../agent-service');
    return (await openAgentCli(agentId));
  });

  registerIpcHandler('agent:quick-launch', async (_event, prompt: string, personaHandle?: string, options: QuickLaunchOptions = {}) => {
    const workspace = getConfigValue('workspace');
    if (!workspace) return { error: 'no_workspace' };
    const persona = findPersona(personaHandle);
    if (personaHandle && !persona) return { error: `There is no agent @${personaHandle}.` };

    if (persona?.runLocation === 'cca') {
      if (options.attachments?.length) {
        return { error: `@${persona.handle} works on GitHub and can't see files from this computer. Remove the attachments, or choose another agent.` };
      }
      const { launchTrackedCloudAgent } = await import('../cloud-agent-poller');
      return launchTrackedCloudAgent({
        spaceId: null,
        prompt: `${persona.instructions}\n\n${prompt}`,
        displayPrompt: prompt,
        workspace: options.workingDirectory ?? workspace,
        personaHandle: persona.handle,
      });
    }

    const { launchQuickAgent } = await import('../agent-service');
    return launchQuickAgent(prompt, workspace, persona, options);
  });

  registerIpcHandler('agent:launch-document', async (_event, spaceId: string, options?: { personaHandle?: string | null; promptOverride?: string }) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return { error: 'no_workspace' };

    const space = (await getSpace(spaceId));
    if (!space || !space.folder) return { error: 'space_not_found' };

    const { launchDocumentAgent } = await import('../agent-service');
    return (await launchDocumentAgent(spaceId, workspace, space.folder, options));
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
    return { ok: true as const };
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

  registerIpcHandler('agent:cloud-status', async (_event, agentId: string) => {
    const { getCloudJobPollResult } = await import('../cloud-agent-poller');
    return getCloudJobPollResult(agentId);
  });

  registerIpcHandler('agent:get-working-dir', async (_event, agentId: string) => {
    const { getAgentWorkingDir } = await import('../agent-service');
    return getAgentWorkingDir(agentId);
  });

}
