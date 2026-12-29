import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { CopilotClient, PermissionRequest, SandboxConfig } from '@microsoft/copilot-sdk';
import { resolveSandboxPolicy, type AgentPersona } from '../config';
import { isPathInside } from '../path-inside';
import { permissionDetail } from '../permission-detail';
import type { SandboxBlock } from '../../shared/chat-types';
import type { SandboxPolicy } from '../../shared/ipc-contract';
import type { AgentSandbox } from './agent-registry';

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

/** The folders a policy names, as absolute paths. */
function foldersOf(policy: SandboxPolicy, workingDir: string) {
  const absolute = (folder: string) => path.resolve(workingDir, folder.replace(/^(?:~|\$HOME)(?=$|[\\/])/, () => os.homedir()));
  return {
    writable: [...(policy.scopeToSpaceFolder ? [workingDir] : []), ...policy.extraReadwritePaths.map(absolute)],
    readonly: policy.extraReadonlyPaths.map(absolute),
    denied: policy.extraDeniedPaths.map(absolute),
  };
}

const isWithin = (folders: string[], file: string) => folders.some(folder => folder === file || isPathInside(folder, file));

/** Whether a sandbox lets its agent change a file. */
export function allowsWriting({ policy }: AgentSandbox, workingDir: string, file: string): boolean {
  const { writable, readonly, denied } = foldersOf(policy, workingDir);
  return isWithin(writable, file) && !isWithin([...readonly, ...denied], file);
}

/** Where a path leads once every link in it is followed. What doesn't exist yet stays as it is written. */
async function followLinks(target: string): Promise<string> {
  const file = path.resolve(target);
  try {
    return await fs.realpath(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Writing to a link that leads nowhere creates the file it leads to.
    const link = await fs.readlink(file).catch(() => null);
    const folder = path.dirname(file);
    if (link !== null) return followLinks(path.resolve(folder, link));
    return folder === file ? file : path.join(await followLinks(folder), path.basename(file));
  }
}

/** Whether two paths are written alike, apart from the case and the folders macOS itself keeps behind links. */
function sameText(a: string, b: string): boolean {
  if (process.platform === 'linux') return a === b;
  const plain = (file: string) => file.replace(/^\/(?=(?:tmp|var|etc)(?:\/|$))/, '/private/').toLowerCase();
  return plain(a) === plain(b);
}

/**
 * Refuse a path that a link leads out of the sandbox. The runtime judges a path
 * as it is written when a session has its own file system, and that of an
 * ephemeral agent follows links.
 */
export async function requireNoWayOut(
  sandbox: AgentSandbox, workingDir: string, target: string, access: 'read' | 'write',
): Promise<void> {
  if (sandbox.state === 'off') return;
  const file = await followLinks(target);
  if (sameText(file, path.resolve(target))) return;
  const { writable, readonly, denied } = foldersOf(sandbox.policy, workingDir);
  const follow = (folders: string[]) => Promise.all(folders.map(followLinks));
  const refused = await follow(access === 'write' ? [...readonly, ...denied] : denied);
  const allowed = await follow(access === 'write' ? writable : [...writable, ...readonly]);
  // Git runs what is in there, outside of any sandbox.
  const isGitFolder = access === 'write' && file.split(path.sep).includes('.git');
  if (isWithin(allowed, file) && !isWithin(refused, file) && !isGitFolder) return;
  throw Object.assign(new Error(`EACCES: a link in this path leads out of the sandbox, '${target}'`), { code: 'EACCES' });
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
        ? ['allow-once', 'allow-for-session', 'disable', 'deny']
        : ['allow-once', 'disable', 'deny'],
    };
  }
  if (sandbox?.state !== 'on') return null;
  if (request.kind === 'mcp' && !sandbox.policy.allowMcpServers && !sandbox.allowedServers.has(request.serverName)) {
    return { kind: 'mcp', target, intention: request.toolTitle, allowedDecisions: ['allow-once', 'allow-for-session', 'disable', 'deny'] };
  }
  return null;
}
