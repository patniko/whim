import type { CopilotSession } from '@microsoft/copilot-sdk';
import type { AgentAnchor } from '../../shared/types';
import type { SandboxPolicy } from '../../shared/ipc-contract';
import type { ScheduledResultContext, UnattendedRun } from '../services/scheduled-result';
import type { ScheduledResultEditor } from '../services/scheduled-result-editor';

export type AgentStatus = 'running' | 'waiting-approval' | 'completed' | 'failed';

export interface AgentSandbox {
  policy: SandboxPolicy;
  /** `off` once the user turns the sandbox off for the rest of the session. */
  state: 'on' | 'off';
  /** MCP servers the user allowed for the rest of the session. */
  allowedServers: Set<string>;
}

export interface CommentAgentContext {
  threadId: string | null;
  personaHandle: string;
  commentBody: string;
  quotedText: string;
  anchor: { prefix?: string; suffix?: string };
  documentDisplayName: string;
  documentLabel: string;
  /**
   * Reports published since the last reply, so completion can reply with a link
   * instead of a summary of work the user cannot see.
   */
  publishedArtifacts: Array<{ artifactId: string; title: string; status?: string }>;
}

export interface AgentRecord {
  agentId: string;
  sessionId: string;
  session?: CopilotSession;
  /** The folder its session works in. */
  workingDir?: string;
  phase?: 'starting' | 'active';
  aborted?: boolean;
  spaceId: string;
  selectedText: string;
  anchor: AgentAnchor;
  status: AgentStatus;
  /** What an agent that is waiting for the user goes back to once every prompt is answered. */
  resumeStatus?: AgentStatus;
  summary: string;
  /** When the agent was launched. Only ephemeral agents have no database row to hold it. */
  createdAt?: string;
  /** Model the session runs on, once chosen or reported. */
  model?: string;
  /** The latest complete message of the agent itself: the answer a comment reply quotes. */
  lastMessage?: string;
  /** The user refused something in this turn, which ends it. */
  refused?: boolean;
  commentContext?: CommentAgentContext;
  /**
   * The document the agent works on, as it was when whim last looked, to notice
   * changes. `touched`: a tool call named the file, so a change is likely its own.
   */
  canvasSnapshot?: { path: string; hashBefore: string; touched?: boolean };
  scheduledResult?: ScheduledResultContext;
  scheduledResultEditor?: ScheduledResultEditor;
  /** Set for every scheduled run until its first turn ends. Nobody is there to answer its prompts. */
  scheduledOccurrence?: UnattendedRun;
  /** Present when the agent was launched in a sandbox. */
  sandbox?: AgentSandbox;
  /** Handle of the agent definition this worker runs as. */
  personaHandle?: string;
  /** Approve permission requests without asking. Never widens the sandbox. */
  yoloMode?: boolean;
  /**
   * When true, the canvas tools alone are auto-approved for this run.  Set for
   * scheduled runs that were launched to produce an artifact: nobody is at the
   * keyboard to answer a prompt, so without this the run would sit waiting for
   * approval until it timed out, which is the one failure mode that makes
   * scheduled reports useless.  Deliberately narrower than `yoloMode` — every
   * other permission still prompts.
   */
  autoApproveCanvasTools?: boolean;
  /** Remote control state — tracks Mission Control integration per session. */
  remote?: { enabled: boolean; remoteSteerable: boolean; url?: string };
  /**
   * Where the session's runtime is executing.  `'cloud'` means the runtime
   * lives in GitHub's cloud (created via `cloud:` option) and survives this
   * app process exiting; `'local'` (the default) means the worker dies when
   * the app does.  Persisted by `agent-persistence` into `agent_sessions`.
   */
  runLocation?: 'local' | 'cloud';
  /** Nothing about this agent is saved: no database rows, and the runtime's own records stay in memory. */
  ephemeral?: boolean;
  /** Cached routing hint; the durable history source marker survives restarts. */
  runtimeHistory?: boolean;
  /**
   * When true, this agent is the dedicated supervisor session launched by the
   * app-level remote-control flow (`setAppRemote(true)`).  Used to distinguish
   * the supervisor from other workspace-level (spaceId='__workspace__') agents
   * so we can safely reuse it across repeated toggles instead of launching a
   * new one each time.  Lives only in memory — not persisted.
   */
  appRemoteSupervisor?: boolean;
}

/** The agents whim is running or can continue right away, by their id. Others are only in the database. */
export class AgentRegistry extends Map<string, AgentRecord> {}

export function truncate(s: string, maxLen: number): string {
  return s.length > maxLen ? s.slice(0, maxLen - 3) + '...' : s;
}
