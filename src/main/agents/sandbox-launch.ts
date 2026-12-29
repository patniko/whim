import * as os from 'os';
import * as path from 'path';
import type { CopilotClient, PermissionRequest, SandboxConfig } from '@microsoft/copilot-sdk';
import { resolveSandboxPolicy, type AgentPersona } from '../config';
import { permissionDetail } from '../permission-detail';
import type { IpcEvents, SandboxPolicy } from '../../shared/ipc-contract';
import type { AgentSandbox } from './agent-registry';

type SandboxBlock = Pick<
  IpcEvents['agent:sandbox-blocked'],
  'kind' | 'target' | 'intention' | 'allowedDecisions'
>;

/** The sandbox an agent definition asks for. An agent at GitHub needs none: its machine is the sandbox. */
export function createSandbox(persona: AgentPersona | undefined, runLocation: 'local' | 'cloud'): AgentSandbox | undefined {
  if (!persona?.sandboxed || runLocation === 'cloud') return undefined;
  return { policy: resolveSandboxPolicy(persona), state: 'on', allowedServers: new Set() };
}

/** The runtime's form of a sandbox policy. It resolves `~` and `$HOME` in paths itself. */
export function buildRuntimeSandboxConfig(policy: SandboxPolicy): SandboxConfig {
  return {
    enabled: true,
    // Turns whatever the sandbox blocks into a question for the user instead of a plain failure.
    allowBypass: true,
    addCurrentWorkingDirectory: policy.scopeToSpaceFolder,
    userPolicy: {
      filesystem: {
        readwritePaths: [...policy.extraReadwritePaths],
        readonlyPaths: [...policy.extraReadonlyPaths],
        deniedPaths: [...policy.extraDeniedPaths],
      },
      network: {
        allowOutbound: policy.allowOutbound,
        allowLocalNetwork: policy.allowLocalNetwork,
      },
    },
  };
}

/** Refuse an agent whose sandbox this computer cannot provide. The runtime would run its commands without one. */
export async function requireSandboxSupport(client: CopilotClient, handle: string | undefined): Promise<void> {
  const { supported, reason } = await client.rpc.sandbox.getHostSupport();
  if (supported) return;
  throw new Error(`@${handle} runs in a sandbox, and this computer can't provide one. ${reason ?? ''}`.trim());
}

/** Whether a sandbox lets its agent change a file. */
export function allowsWriting({ policy }: AgentSandbox, workingDir: string, file: string): boolean {
  const within = (folders: string[]) => folders.some(folder => {
    const expanded = folder.replace(/^(?:~|\$HOME)(?=$|[\\/])/, () => os.homedir());
    const relative = path.relative(path.resolve(workingDir, expanded), file);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
  return within([...(policy.scopeToSpaceFolder ? [workingDir] : []), ...policy.extraReadwritePaths])
    && !within([...policy.extraReadonlyPaths, ...policy.extraDeniedPaths]);
}

/**
 * What the model is told about its limits, so it stays inside them instead of
 * discovering them one refusal at a time. An `mxc-only` agent exists to show the
 * sandbox at work, so it is deliberately not warned.
 */
export function sandboxInstructions({ policy }: AgentSandbox): string {
  if (policy.enforcementMode === 'mxc-only') return '';
  const writable = [...(policy.scopeToSpaceFolder ? ['your working directory'] : []), ...policy.extraReadwritePaths];
  return [
    '[SANDBOX MODE] You are running in a sandbox.',
    writable.length ? `You may read and change files in: ${writable.join(', ')}.` : 'You may not change any files.',
    policy.extraReadonlyPaths.length ? `You may only read: ${policy.extraReadonlyPaths.join(', ')}.` : '',
    policy.extraDeniedPaths.length ? `You may not open: ${policy.extraDeniedPaths.join(', ')}.` : '',
    policy.allowOutbound ? '' : 'Commands have no network access.',
    'The user is asked before anything goes beyond these limits. Stay inside them unless the task needs more, and never work around a refusal.',
  ].filter(Boolean).join(' ');
}

/** What a request needs that the sandbox does not allow, or null when the sandbox already contains it. */
export function sandboxBlock(sandbox: AgentSandbox | undefined, request: PermissionRequest): SandboxBlock | null {
  const target = permissionDetail(request);
  if ('requestSandboxBypass' in request && request.requestSandboxBypass) {
    return {
      kind: request.kind,
      target,
      intention: request.requestSandboxBypassReason ?? request.intention,
      // Only a path can be added to the sandbox for the rest of the session.
      allowedDecisions: 'sandboxPathGrant' in request && request.sandboxPathGrant
        ? ['allow-once', 'allow-for-session', 'disable']
        : ['allow-once', 'disable'],
    };
  }
  if (sandbox?.state !== 'on') return null;
  if (request.kind === 'mcp' && !sandbox.policy.allowMcpServers && !sandbox.allowedServers.has(request.serverName)) {
    return { kind: 'mcp', target, intention: request.toolTitle, allowedDecisions: ['allow-once', 'allow-for-session', 'disable'] };
  }
  return null;
}
