import * as fs from 'fs';
import * as path from 'path';
import type { CopilotSession, CreateSessionOptions, SessionOptionsBase, Tool } from '@microsoft/copilot-sdk';
import { ensureEphemeralCopilotClient, getCopilotClient } from '../ai';
import { getConfigValue, type AgentPersona } from '../config';
import { defaultModel } from '../default-model';
import { getAllMcpServers } from '../mcp';
import { getWorkspaceRepo } from '../cloud-agent';
import { parseFrontmatter } from '../../shared/frontmatter';
import { listSkills } from '../storage';
import { followMovedFile, isPathContainedBy } from '../workspace';
import type { CanvasSessionConfig } from '../canvas/canvas-session';
import { describeWorkerControl } from '../tools/worker-control';
import type { AgentRecord, AgentRegistry } from './agent-registry';
import { createEphemeralSessionFs } from './ephemeral-session-fs';
import type { InteractionBroker } from './interaction-broker';
import { buildRuntimeSandboxConfig, requireNoWayOut, requireSandboxSupport, sandboxInstructions } from './sandbox-launch';

export const COPILOT_NOT_RUNNING = 'Copilot is not running. Restart whim and try again.';
export const LAUNCH_CANCELLED = 'This worker was stopped before it started.';

/** Build a system prompt fragment describing available CLI tools */
function buildCliToolsPrompt(): string {
  const tools = getConfigValue('cliTools') || [];
  if (tools.length === 0) return '';
  const lines = tools.map((t: { name: string; description: string }) => `- \`${t.name}\`: ${t.description}`);
  return `The following CLI tools may be available in the environment (verify before use):\n${lines.join('\n')}`;
}

/** The agent definition with this handle, if it still exists. */
export function findPersona(handle: string | null | undefined): AgentPersona | undefined {
  return handle ? ((getConfigValue('personas') as AgentPersona[]) || []).find(persona => persona.handle === handle) : undefined;
}

/**
 * Where the folder of an agent is now. Completing a space moves its folder to
 * the archive, and reopening the space brings it back.
 */
export function currentFolder(folder: string, workspaceRoot: string): string {
  if (!isPathContainedBy(workspaceRoot, folder)) return folder;
  return path.dirname(followMovedFile(workspaceRoot, path.join(folder, 'canvas.md')));
}

type LinkedSkills = NonNullable<SessionOptionsBase['skills']>;

/**
 * The skills a canvas links in its frontmatter, as session options. Undefined
 * when it links none, so that nothing is loaded behind the user's back.
 */
export async function resolveLinkedSkills(canvasContent: string, workspaceRoot: string): Promise<LinkedSkills | undefined> {
  const { frontmatter } = parseFrontmatter(canvasContent);
  const linked = new Set<string>(Array.isArray(frontmatter.skills) ? frontmatter.skills : []);
  if (linked.size === 0) return undefined;
  return {
    directories: [path.join(workspaceRoot, '.agents', 'skills')],
    disabledSkills: (await listSkills()).filter(skill => !linked.has(skill.id)).map(skill => skill.name),
  };
}

/** Everything that decides how an agent's session is set up, at launch and every time it is resumed. */
export interface SessionPlan {
  record: AgentRecord;
  workingDir: string;
  /** The definition the agent runs as. Its instructions come first. */
  persona?: AgentPersona;
  /** What this session is about. */
  context?: string;
  tools: Tool<any>[];
  /** The only tools the session may use, instead of all of them. */
  availableTools?: string[];
  /** The only MCP servers the session may use, instead of all of them. */
  onlyServers?: readonly string[];
  skills?: LinkedSkills;
  canvas?: CanvasSessionConfig;
}

interface Deps { broker: InteractionBroker; registry: AgentRegistry }

/**
 * Create the session of an agent, or load an existing one again. The runtime
 * keeps none of its setup when it reloads a session: not the sandbox, the
 * agent's instructions, its tools nor the handlers. So both go through here.
 */
export async function openSession(plan: SessionPlan, deps: Deps, sessionId?: string): Promise<CopilotSession> {
  const { record, workingDir, persona } = plan;
  const client = await clientFor(record);
  if (!client) throw new Error(COPILOT_NOT_RUNNING);
  record.workingDir = workingDir;
  if (record.sandbox) await requireSandboxSupport(client, record.personaHandle);
  record.model ??= persona?.model || await defaultModel();
  const config = buildSessionConfig(plan, deps);
  if (sessionId) {
    if (record.runLocation !== 'cloud') return client.resumeSession(sessionId, config);
    // After a restart the runtime does not know the sessions it runs at GitHub.
    // Those kept working, so what they are waiting for still counts.
    await client.rpc.sessions.connect({ sessionId });
    return client.resumeSession(sessionId, { ...config, continuePendingWork: true });
  }
  const cloud = await cloudOptions(record, workingDir);
  if (record.aborted) throw new Error(LAUNCH_CANCELLED);
  return client.createSession({ ...config, ...cloud });
}

function buildSessionConfig(
  { record, workingDir, persona, context, tools, availableTools, onlyServers, skills, canvas }: SessionPlan,
  { broker, registry }: Deps,
): SessionOptionsBase {
  const { sandbox } = record;
  const servers = Object.entries(!sandbox || sandbox.policy.allowMcpServers ? getAllMcpServers() : {})
    .filter(([name]) => !onlyServers || onlyServers.includes(name));
  const instructions = [
    persona?.instructions, context, onlyServers ? '' : buildCliToolsPrompt(), sandbox && sandboxInstructions(sandbox),
  ].filter(Boolean).join('\n\n');

  return {
    workingDirectory: workingDir,
    ...(record.model ? { model: record.model } : {}),
    ...(instructions ? { systemMessage: { mode: 'append', content: `\n${instructions}` } } : {}),
    events: { streaming: true, onEvent: event => broker.observe(record, event) },
    mcp: { servers: servers.length > 0 ? Object.fromEntries(servers) : undefined },
    tools: {
      definitions: tools.map(withReasons),
      ...(availableTools ? { availableTools } : {}),
      // whim's own fetch tool normally replaces the runtime's. Taking it away
      // would bring the runtime's back.
      ...(sandbox && !sandbox.policy.allowWebFetch ? { excludedTools: ['builtin:web_fetch'] } : {}),
    },
    permissions: {
      onRequest: request => broker.requestPermission(record, request, {
        described: describeWorkerControl(request, { broker, registry }),
      }),
      ...(sandbox?.state === 'on' ? { sandbox: buildRuntimeSandboxConfig(sandbox.policy) } : {}),
    },
    interaction: {
      onUserInputRequest: request => broker.requestUserInput(record, request),
      onElicitationRequest: context => broker.requestElicitation(record, context),
    },
    ...(skills ? { skills } : {}),
    ...canvas,
    ...(record.ephemeral && record.runLocation !== 'cloud' ? {
      state: {
        createSessionFsProvider: () => createEphemeralSessionFs(
          sandbox && ((target, access) => requireNoWayOut(sandbox, workingDir, target, access))),
        enableCrossSessionStore: false,
        embeddingCacheStorage: 'in-memory',
        memory: { enabled: false },
      },
    } : {}),
  };
}

/** The runtime only tells an agent that a tool threw, not why. Knowing the reason, it can do better. */
function withReasons<T>(tool: Tool<T>): Tool<T> {
  const { handler } = tool;
  return !handler ? tool : {
    ...tool,
    handler: async (args, invocation) => {
      try {
        return await handler(args, invocation);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { resultType: 'failure', textResultForLlm: reason, error: reason };
      }
    },
  };
}

/** Where a cloud agent works: a machine at GitHub, with the workspace's repository when it has one. */
async function cloudOptions(record: AgentRecord, workingDir: string): Promise<Pick<CreateSessionOptions, 'cloud'>> {
  if (record.runLocation !== 'cloud') return {};
  const repository = await getWorkspaceRepo(workingDir);
  return { cloud: repository ? { repository: { owner: repository.owner, name: repository.repo } } : {} };
}

/** The runtime a session lives in. Local ephemeral sessions have their own, which writes nothing to disk. */
async function clientFor(record: Pick<AgentRecord, 'ephemeral' | 'runLocation'>) {
  return record.ephemeral && record.runLocation !== 'cloud' ? ensureEphemeralCopilotClient() : getCopilotClient();
}

/** Files to send along with a message, checked before anything is sent. */
export function toAttachments(files: ReadonlyArray<{ path: string; displayName?: string }> = []) {
  return files.map(({ path: file, displayName = path.basename(file) }) => {
    if (!path.isAbsolute(file) || !fs.existsSync(file)) {
      throw new Error(`whim could not find ${displayName}. Attach it again.`);
    }
    const type = fs.statSync(file).isDirectory() ? 'directory' as const : 'file' as const;
    return { type, path: file, displayName };
  });
}
