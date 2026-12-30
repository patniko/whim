import * as fs from 'fs';
import { getCopilotClient } from '../ai';
import { launchCliInTerminal, launchSessionInTerminal } from '../session';
import { getConfigValue } from '../config';
import { publishSessionForCli } from '../ahp-host';
import type { AgentRegistry } from './agent-registry';
import type { AgentPersistence } from './agent-persistence';
import { reviveAgent } from './sdk-runner';
import { COPILOT_NOT_RUNNING, currentFolder } from './session-config';

/** Shared dependencies injected from agent-service at init time. */
let registry: AgentRegistry;
let persistence: AgentPersistence;

export function initCliRunner(deps: { registry: AgentRegistry; persistence: AgentPersistence }): void {
  registry = deps.registry;
  persistence = deps.persistence;
}

/**
 * Open an agent's session in the Copilot CLI bundled with whim.
 *
 * A local session keeps running in whim's runtime: whim publishes it on its
 * AHP host and the CLI attaches, so both show the same live conversation and
 * either can answer a pending approval. Sessions whim does not run — cloud
 * sessions, which cannot be published, and sessions the CLI itself created —
 * are resumed by the CLI directly, as before.
 */
export async function openAgentCli(agentId: string): Promise<{ error?: string }> {
  const workspaceRoot = getConfigValue('workspace');
  if (!workspaceRoot) return { error: 'Open a workspace first.' };

  const record = registry.get(agentId);
  const persisted = await persistence.getSession(agentId);
  if (!record && !persisted) return { error: 'This worker no longer exists.' };
  if (record?.ephemeral) {
    return { error: 'This worker keeps no history, so it can\'t be opened in the Copilot CLI.' };
  }
  if (persisted?.source === 'cca') {
    return { error: 'This worker runs on GitHub, so it can\'t be opened in the Copilot CLI.' };
  }
  const folder = currentFolder(persisted?.working_dir || workspaceRoot, workspaceRoot);
  const cwd = fs.existsSync(folder) ? folder : workspaceRoot;

  try {
    const client = getCopilotClient();
    if (!client) return { error: COPILOT_NOT_RUNNING };

    const cloud = record ? record.runLocation === 'cloud' : persisted?.run_location === 'cloud';
    if (cloud || persisted?.source === 'cli') {
      const sessionId = record?.sessionId ?? persisted!.session_id;
      // Release whim's lock so the CLI doesn't warn that the session is in use.
      await client.rpc.sessions.releaseLock({ sessionId }).catch((err: unknown) => {
        console.warn(`[cli-runner] Failed to release session lock for ${sessionId}:`, err);
      });
      await launchSessionInTerminal(sessionId, cwd);
      return {};
    }

    // The host admits only the signed-in GitHub account, so it cannot start without one.
    if (!(await client.getAuthStatus()).isAuthenticated) {
      return { error: 'Sign in to GitHub in Settings → Environment to open workers in the Copilot CLI.' };
    }
    // Only a live session can be published: bring back one the user stopped
    // or one from before the app restarted.
    const revived = await reviveAgent(agentId);
    if ('error' in revived) return revived;
    await launchCliInTerminal(await publishSessionForCli(client, workspaceRoot, revived.record.sessionId), cwd);
    return {};
  } catch (err: any) {
    return { error: err?.message || 'The Copilot CLI could not be opened.' };
  }
}
