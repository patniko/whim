/**
 * Typed IPC contract — the single source of truth for every IPC channel,
 * its argument types, and its return type.
 *
 * This file is **types only** — no runtime code.
 */

import type { Space, CreateSpaceInput, Attachment, AgentAnchor, AgentSession, LinkPreviewMeta, RecurrenceResult, RecallMatch, Skill, SkillContent, SkillInvocationInput, SkillInvocationResult, SkillScheduleFrequency, CanvasTarget, SpaceCanvasArtifact, UpdateState, ExportFormat, ExportDestination, ActivityStats } from './types';
import type { ChatEvent, ElicitationSchema, ElicitationFieldValue } from './chat-types';
import type { SubagentInfo } from './subagent-types';
import type { ScheduleOptions } from './skill-schedule';
import type { SpacePageRequest, PageRequest, SpacePage, Page, ChatHistoryPage, AgentPageRequest, AgentPage } from './paging';

// ---------------------------------------------------------------------------
// Helper types needed by the contract that don't exist in shared/ yet
// ---------------------------------------------------------------------------

export interface CanvasSaveResult {
  success: boolean;
  content?: string;
  error?: string;
}

export interface StorageStatus {
  state: 'closed' | 'opening' | 'ready' | 'closing' | 'failed';
  generation: number;
  pending: number;
  indexing: boolean;
}

export interface EditorFlushRequest {
  token: string;
  reason: 'quit' | 'update' | 'workspace';
}
export interface EditorFlushResult {
  token: string;
  ok: boolean;
  error?: string;
}

/**
 * What a link inside a canvas refers to. The decision is shared; each client
 * applies it in the way that makes sense where it runs. See
 * main/canvas/link-target.ts.
 */
export type CanvasLinkTarget =
  | { kind: 'external'; url: string }
  | { kind: 'canvas'; filePath: string }
  | { kind: 'file'; filePath: string }
  | { kind: 'none'; reason: 'no_workspace' | 'invalid_url' | 'unresolved' };

export type SpaceUpdates = Partial<
  Pick<Space, 'description' | 'body' | 'client' | 'due_at' | 'due_at_utc' | 'status' | 'attachments'>
>;

export interface SpaceEvent {
  id: string;
  space_id: string;
  event_type: string;
  due_at: string | null;
  due_at_utc: string | null;
  completed_at: string | null;
  recurrence_json: string | null;
  created_at: string;
  space_description: string | null;
  space_client: string | null;
  session_id: string | null;
}

export interface AgentListItem {
  agentId: string;
  sessionId: string;
  status: 'running' | 'waiting-approval' | 'completed' | 'failed';
  summary: string;
  selectedText: string;
  quotedText: string;
  anchor: AgentAnchor;
  /** The model this worker uses; missing when the runtime chose it. */
  model?: string | null;
}

export interface AgentListAllItem extends AgentListItem {
  spaceId: string;
  /** Title of the space the worker belongs to, also for a worker on one of its pages. */
  spaceTitle?: string | null;
  createdAt: string;
  pendingApprovalId: string | null;
  pendingPermissionKind: string | null;
  pendingIntention: string | null;
  pendingPath: string | null;
  source: 'sdk' | 'cli' | 'cca';
  personaHandle: string | null;
  yoloMode: boolean;
  sandboxed: boolean;
  quotedText: string;
  /**
   * Where the agent's runtime executes.  Cloud sessions survive across app
   * restarts — the renderer should not treat them as "session lost" when
   * they appear with `running` status but no live in-memory record.
   */
  runLocation: 'local' | 'cloud';
}

export interface CanvasCommit {
  sha: string;
  shortSha: string;
  message: string;
  date: string;
  relativeDate: string;
  filesChanged: string[];
}

export interface GitSyncStatus {
  /** false if not a git repo, no remote, or git unavailable */
  available: boolean;
  /** Why sync is unavailable, if applicable */
  unavailableReason?: 'not-a-repo' | 'no-upstream' | 'detached-head' | 'git-not-found';
  branch: string | null;
  /** Commits ahead of upstream (ready to push) */
  ahead: number;
  /** Commits behind upstream (available to pull) */
  behind: number;
}

// Types currently only in src/main/config.ts — duplicated here so both
// main and renderer can reference them.  A later phase will unify.

export interface AgentPersona {
  id: string;
  handle: string;       // @mention name (stored lowercase, no @ prefix)
  instructions: string;
  model: string;        // model ID; empty = the one chosen in Settings
  runLocation: 'local' | 'cca' | 'cloud';  // where to execute the agent
  sandboxed?: boolean;  // enable runtime sandbox for this persona
  emoji?: string;       // emoji avatar for presence and worker tabs
  /**
   * Replaces `AppConfig.sandboxDefaultPolicy` for this persona. When
   * `sandboxed` is true and this is undefined, the default applies.
   */
  sandboxPolicyOverride?: SandboxPolicy;
  /** When true, agents launched with this persona automatically enable yolo mode (auto-approve all permissions). */
  yolo?: boolean;
  /** When true, session state is kept in-memory only — nothing persisted to disk or DB. */
  ephemeral?: boolean;
  /**
   * Whether an agent launched with this persona may publish canvas reports,
   * and which canvas type it uses. `true` selects the built-in `whim-report`.
   *
   * Skill runs derive the same capability from their space's frontmatter. A
   * persona carries it instead for comment-launched runs, which have no
   * invocation frontmatter to read it from.
   */
  canvas?: boolean | string;
}

/** Sandbox policy applied to a sandboxed agent.  See docs/mxc-sandbox-schema.md. */
export interface SandboxPolicy {
  scopeToSpaceFolder: boolean;
  extraReadwritePaths: string[];
  extraReadonlyPaths: string[];
  extraDeniedPaths: string[];
  allowMcpServers: boolean;
  allowWebFetch: boolean;
  allowOutbound: boolean;
  allowLocalNetwork: boolean;
  /**
   * Which enforcement layers run for sandboxed agents.
   *
   * - `'both'` (default): host-side guards (read-only shell classifier, path-policy
   *   hook, path-aware permission handler) run before MXC. Most denials are caught
   *   host-side and never reach MXC.
   * - `'mxc-only'`: host-side guards are skipped — MXC's AppContainer + network
   *   firewall is the sole enforcer for the shell tool. Path-bearing SDK tools
   *   (view/edit/create/glob/grep) become unrestricted because MXC does not see
   *   them. Use only when verifying MXC's own enforcement; less safe than `both`.
   */
  enforcementMode: 'both' | 'mxc-only';
}

/** Default sandbox policy: maximum restriction (space folder only, no network, no MCP, no web fetch). */
export const DEFAULT_SANDBOX_POLICY: SandboxPolicy = {
  scopeToSpaceFolder: true,
  extraReadwritePaths: [],
  extraReadonlyPaths: [],
  extraDeniedPaths: [],
  allowMcpServers: false,
  allowWebFetch: false,
  allowOutbound: false,
  allowLocalNetwork: false,
  enforcementMode: 'both',
};

/**
 * Identifier of the enforcement layer that produced a sandbox denial. Surfaced
 * in `SandboxBlockRequest.layer` so the renderer's bubble-up banner can show
 * which guard fired and so logs can be filtered by layer.
 *
 * - `host:readonly-classifier` — read-only shell classifier (host-side, pre-tool)
 * - `host:path-policy` — path-policy hook for view/edit/create/glob/grep (host-side, pre-tool)
 * - `host:web-fetch` — web_fetch host-side denial (pre-tool)
 * - `host:permission` — path-aware permission handler (host-side, runtime read/write request)
 * - `mxc-only:auto-approve` — auto-approval breadcrumb in `mxc-only` mode (no host-side gate; logged for traceability)
 * - `mxc:shell-denial-suspected` — heuristic detection of MXC AppContainer denial in shell output (post-tool)
 */
export type SandboxLayer =
  | 'host:readonly-classifier'
  | 'host:path-policy'
  | 'host:web-fetch'
  | 'host:permission'
  | 'mxc-only:auto-approve'
  | 'mxc:shell-denial-suspected'   // legacy alias — kept for in-flight messages
  | 'mxc:shell-denial-high'
  | 'mxc:shell-denial-medium'
  | 'mxc:shell-denial-network';

/** Where the Copilot runtime found the GitHub credential it is using. */
export type CopilotAuthSource =
  | 'sign-in'       // stored by a GitHub sign-in (Whim's or the Copilot CLI's); shared with the CLI
  | 'github-cli'    // the GitHub CLI's (`gh`) login
  | 'environment'   // a token in the environment (COPILOT_GITHUB_TOKEN, GH_TOKEN, GITHUB_TOKEN)
  | 'other';

export interface CopilotAuthState {
  signedIn: boolean;
  login: string | null;
  /** GitHub host URL, e.g. https://github.com */
  host: string | null;
  source: CopilotAuthSource | null;
  /** Why the account could not be read or changed. */
  error?: string;
}

/** `web` signs in through the browser; `device-code` shows a code to enter on github.com. */
export type GitHubSignInMethod = 'web' | 'device-code';

export type GitHubSignInProgress =
  | { kind: 'browser' }
  | { kind: 'device-code'; userCode: string; verificationUri: string; expiresIn: number };

export type GitHubSignInResult =
  | { ok: true; state: CopilotAuthState }
  | { ok: false; cancelled?: boolean; error?: string };

export interface CliToolDefinition {
  name: string;
  description: string;
}

export interface CustomMcpServer {
  name: string;
  type: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  tools: string[];
}

export interface DiscoveredMcpServer {
  name: string;
  source: 'config' | 'plugin';
  type: string;
  command?: string;
  url?: string;
}

/**
 * Security scope of a network interface. This — not the vendor or product that
 * created the interface — is what determines the exposure of binding to it.
 */
export type InterfaceScope = 'loopback' | 'private' | 'vpn' | 'public';

export interface WebRemoteInterface {
  name: string;
  address: string;
  family: 'IPv4' | 'IPv6';
  internal: boolean;
  scope: InterfaceScope;
  label: string;
}

/**
 * A persisted "where should this be exposed" choice. Stored as interface
 * identity rather than a literal address, because addresses change (DHCP,
 * VPN reconnect, roaming) while the user's intent does not.
 */
export type WebRemoteBindSelection =
  | { kind: 'interface'; interfaceName: string; family: 'IPv4' | 'IPv6' }
  | { kind: 'address'; address: string }
  | { kind: 'all'; family: 'IPv4' | 'IPv6' };

export type WebRemoteBindingState = 'listening' | 'pending' | 'failed';

/** Per-selection status, so the UI can explain exactly what is and isn't up. */
export interface WebRemoteBindingStatus {
  selection: WebRemoteBindSelection;
  label: string;
  scope: InterfaceScope;
  state: WebRemoteBindingState;
  addresses: string[];
  /** Populated when state is 'pending' or 'failed'. */
  detail: string | null;
}

export type WebRemoteTlsMode = 'auto' | 'custom';

export interface WebRemoteTlsState {
  mode: WebRemoteTlsMode;
  /** True when the server is actually serving HTTPS. */
  active: boolean;
  /** SHA-256 fingerprint of the served certificate, for out-of-band verification. */
  fingerprint: string | null;
  expiresAt: string | null;
  error: string | null;
}

/** A browser that has completed the token exchange and holds a session cookie. */
export interface WebRemoteDevice {
  id: string;
  label: string;
  createdAt: string;
  lastSeenAt: string;
  lastAddress: string | null;
  userAgent: string | null;
}

export interface WebRemoteState {
  enabled: boolean;
  /** True only when every selected interface is actually listening. */
  running: boolean;
  port: number;
  token: string;
  selections: WebRemoteBindSelection[];
  bindings: WebRemoteBindingStatus[];
  interfaces: WebRemoteInterface[];
  urls: string[];
  qrDataUrl: string | null;
  error: string | null;
  tls: WebRemoteTlsState;
  /** The user's own certificate, kept while automatic certificates are in use. */
  tlsCertPath: string;
  tlsKeyPath: string;
  /** Extra hostnames accepted in the Host header (e.g. a reverse proxy). */
  allowedHosts: string[];
  devices: WebRemoteDevice[];
  /** Most recent requests, newest first. Redacted — no query strings or bodies. */
  activity: WebRemoteActivityEntry[];
}

/** The remote web access form, always sent whole. */
export interface WebRemoteConfig {
  port: number;
  selections: WebRemoteBindSelection[];
  tlsMode: WebRemoteTlsMode;
  tlsCertPath: string;
  tlsKeyPath: string;
  allowedHosts: string[];
}

/** A refused value and the part of the form to show the message beside. */
export interface WebRemoteConfigError {
  error: string;
  field: 'port' | 'interfaces' | 'certificate' | 'hostnames';
}

export interface WebRemoteActivityEntry {
  at: number;
  method: string;
  path: string;
  /** IPC channel for `/api/invoke` calls, null otherwise. */
  channel: string | null;
  status: number;
  outcome: 'ok' | 'denied' | 'error' | 'rate-limited';
  identity: string;
  remoteAddress: string;
  durationMs: number;
}

export interface HotkeyConfig {
  toggleWindow: string;
  canvasPinToTop: string;
  canvasNewPage: string;
  popOutWindow: string;
  toggleSearch: string;
  switchProfile: string;
  close: string;
  navigateUp: string;
  navigateDown: string;
  openSubmit: string;
  stopRecording: string;
}

/** A workspace profile as resolved for the renderer (includes computed displayName). */
export interface ResolvedProfile {
  id: string;
  path: string;
  name: string | null;     // user override (null = using default)
  displayName: string;     // override, else git remote repo name, else folder name
  tint: string | null;     // hex color or null
}

export interface ProfilesState {
  profiles: ResolvedProfile[];
  activeProfileId: string | null;
}

export interface CloudJobResult {
  jobId: string;
  sessionId: string;
  actor: { id: string; login: string };
  createdAt: string;
  updatedAt: string;
}

export interface CloudJobPollResult {
  jobId: string;
  sessionId: string;
  problemStatement: string;
  status: string;
  result?: string;
  actor: { id: string; login: string };
  createdAt: string;
  updatedAt: string;
  pullRequest?: { id: string; number: number; url?: string };
  workflowRun?: { id: string };
  error?: { message: string };
  url?: string;
}

// ---------------------------------------------------------------------------
// 1. Commands — ipcMain.handle / ipcRenderer.invoke
// ---------------------------------------------------------------------------

export interface IpcCommands {
  'storage:status': { args: []; result: StorageStatus };
  // ── Intents ──────────────────────────────────────────────
  'space:create': { args: [input: CreateSpaceInput]; result: Space };
  'space:list': { args: []; result: Space[] };
  'space:list-page': { args: [request?: SpacePageRequest]; result: SpacePage };
  'space:get': { args: [id: string]; result: Space | null };
  'space:events-page': { args: [request?: PageRequest]; result: Page<SpaceEvent> };
  'activity:list-page': { args: [request?: import('./paging').ActivityPageRequest]; result: import('./paging').ActivityPage };
  'space:update': { args: [id: string, updates: SpaceUpdates]; result: Space | null };
  'space:delete': { args: [id: string]; result: boolean };
  'space:dismiss-recurrence': { args: [id: string]; result: boolean };
  'space:events': { args: [limit?: number]; result: SpaceEvent[] };
  'activity:stats': { args: [windowDays?: number]; result: ActivityStats };
  'space:resolve-date': { args: [dateText: string]; result: { due_at: string; due_at_utc: string | null } | null };
  'space:classify': { args: [text: string]; result: { type: 'space' | 'query'; answer?: string } };
  'space:summarize-title': { args: [canvasContent: string]; result: { title: string | null } };
  'space:search': { args: [query: string]; result: Space[] };
  'space:unarchive': { args: [id: string]; result: Space | null };

  // ── Voice ────────────────────────────────────────────────
  'voice:transcribe': { args: [audioData: number[]]; result: string };

  // ── Settings ─────────────────────────────────────────────
  'settings:get': { args: [key: string]; result: unknown };
  'fonts:list': { args: []; result: string[] };
  'settings:set': { args: [key: string, value: string]; result: { ok: true } | { error: string } };
  'web-remote:get-state': { args: []; result: WebRemoteState };
  'web-remote:set-enabled': { args: [enabled: boolean]; result: WebRemoteState };
  'web-remote:set-config': { args: [config: WebRemoteConfig]; result: WebRemoteState | WebRemoteConfigError };
  'web-remote:revoke-device': { args: [deviceId: string]; result: WebRemoteState };
  'web-remote:regenerate-token': { args: []; result: WebRemoteState };

  // ── Hotkeys ──────────────────────────────────────────────
  'hotkeys:get': { args: []; result: HotkeyConfig };
  'hotkeys:set': { args: [key: string, accelerator: string]; result: { ok: true } | { error: string } };
  'hotkeys:reset': { args: [key?: string]; result: { ok: true } | { error: string } };
  'hotkeys:toggle-status': { args: []; result: { accelerator: string; registered: boolean } };

  // ── GitHub account / Models ──────────────────────────────
  'auth:get-state': { args: []; result: CopilotAuthState };
  'auth:sign-in': { args: [method: GitHubSignInMethod]; result: GitHubSignInResult };
  'auth:cancel-sign-in': { args: []; result: { ok: true } };
  'auth:sign-out': { args: []; result: CopilotAuthState };
  'models:list': { args: []; result: Array<{ id: string; name: string }> };
  'models:list-detailed': {
    args: [];
    result: { models: Array<{ id: string; name?: string }>; error: string | null };
  };

  // ── Personas ─────────────────────────────────────────────
  'personas:list': { args: []; result: AgentPersona[] };
  'personas:save': { args: [personas: AgentPersona[]]; result: { ok: true } | { error: string } };

  // ── MCP servers ──────────────────────────────────────────
  'mcp:list-discovered': { args: []; result: DiscoveredMcpServer[] };
  'mcp:list-custom': { args: []; result: CustomMcpServer[] };
  'mcp:save-custom': { args: [servers: CustomMcpServer[]]; result: { ok: true } | { error: string } };

  // ── CLI tools ────────────────────────────────────────────
  'cli-tools:list': { args: []; result: CliToolDefinition[] };
  'cli-tools:save': { args: [tools: CliToolDefinition[]]; result: { ok: true } | { error: string } };

  // ── Sandbox default policy ───────────────────────────────
  'sandbox:get-default': { args: []; result: SandboxPolicy };
  'sandbox:save-default': { args: [policy: SandboxPolicy]; result: { ok: true; policy: SandboxPolicy } | { error: string } };
  'sandbox:open-config-preview': { args: [policy: SandboxPolicy]; result: { ok: true; path: string } | { error: string } };

  // ── Sessions ─────────────────────────────────────────────
  'session:launch': { args: [spaceId: string]; result: { success: boolean; error?: string } };
  'session:active-spaces': { args: []; result: string[] };

  // ── Workspace / Shell ────────────────────────────────────
  'workspace:select': { args: []; result: { selected: boolean; path: string | null } };
  'workspace:clear': { args: []; result: { ok: true } };

  // ── Workspace profiles ───────────────────────────────────
  'profiles:list': { args: []; result: ProfilesState };
  'profiles:add': { args: []; result: { added: boolean; profileId: string | null } };
  'profiles:activate': { args: [id: string]; result: { ok: boolean; error?: string } };
  'profiles:cycle': { args: []; result: { ok: boolean; profileId?: string } };
  'profiles:update': { args: [id: string, patch: { name?: string | null; tint?: string | null }]; result: { ok: boolean } };
  'profiles:remove': { args: [id: string]; result: { ok: boolean } };
  'shell:openPath': { args: [folderPath: string]; result: string };
  'shell:openExternal': { args: [url: string]; result: { ok: true } };

  // ── Git sync ────────────────────────────────────────────
  'workspace:git-status': { args: []; result: GitSyncStatus };
  'workspace:git-push': { args: []; result: { ok: true } | { error: string } };
  'workspace:git-pull': { args: []; result: { ok: true } | { error: string; conflict?: boolean } };

  // ── Canvas artifacts ─────────────────────────────────────
  'canvas-artifact:list': { args: [spaceId: string]; result: { artifacts: SpaceCanvasArtifact[] } };
  'canvas-artifact:list-all': { args: [spaceIds?: string[]]; result: { artifacts: SpaceCanvasArtifact[] } };
  'canvas-artifact:open': {
    args: [spaceId: string, artifactId: string];
    result: { ok: true } | { error: string };
  };

  // ── Canvas ───────────────────────────────────────────────
  'canvas:read': { args: [spaceId: string]; result: { content: string; error?: string } };
  'canvas:has-content': { args: [spaceId: string]; result: { hasContent: boolean } };
  /**
   * `base` is the exact text this editor last loaded or saved. When the file
   * has moved on since, both sets of edits are merged against it, so several
   * editors can have the same document open. If the result carries `content`,
   * the editor must show it; either way the stored text is its next `base`.
   */
  'canvas:write': { args: [spaceId: string, content: string, base?: string]; result: CanvasSaveResult };
  /** As `canvas:write`, then releases the document. `null` means nothing to save. */
  'canvas:close': { args: [spaceId: string, content: string | null, base?: string]; result: CanvasSaveResult };
  'canvas:paste-file': { args: [spaceId: string, filename: string, dataArray: number[]]; result: { relativePath?: string; filename?: string; error?: string } };
  'canvas:resolve-attachment': { args: [spaceId: string, relativePath: string]; result: { path: string; mimeType: string } | { error: string } };
  'canvas:fetch-link-meta': { args: [url: string]; result: LinkPreviewMeta };
  'canvas:history': { args: [spaceId: string]; result: { commits: CanvasCommit[]; error?: string } };
  'canvas:restore': { args: [spaceId: string, sha: string]; result: { success: boolean; error?: string } };
  'canvas:preview-version': { args: [spaceId: string, sha: string]; result: { content: string; error?: string } };

  // ── Canvas child pages ────────────────────────────────────
  'canvas:create-page': { args: [spaceId: string, pageName: string]; result: { success: boolean; page: string; error?: string } };
  'canvas:read-page': { args: [spaceId: string, pageName: string]; result: { content: string; error?: string } };
  'canvas:write-page': { args: [spaceId: string, pageName: string, content: string, base?: string]; result: CanvasSaveResult };
  'canvas:close-page': { args: [spaceId: string, pageName: string, content: string | null, base?: string]; result: CanvasSaveResult };
  'canvas:list-pages': { args: [spaceId: string]; result: { pages: string[]; error?: string } };
  'canvas:open-link': { args: [spaceId: string, url: string]; result: { action: 'canvas' | 'external' | 'none'; error?: string } };
  /** What a link refers to, without opening it — see main/canvas/link-target.ts. */
  'canvas:resolve-link': { args: [spaceId: string, url: string]; result: CanvasLinkTarget };
  'canvas:read-file': { args: [spaceId: string, relativePath: string]; result: { data?: number[]; mimeType?: string; error?: string } };

  // ── Canvas export / sharing ───────────────────────────────
  'canvas:export': { args: [spaceId: string, format: ExportFormat]; result: { path: string } | { error: string } };
  'canvas:share': { args: [spaceId: string, format: ExportFormat]; result: { ok: true; method: 'os-share' | 'reveal' } | { error: string } };
  'canvas:export-to-destination': { args: [spaceId: string, destinationId: string, format?: ExportFormat]; result: { path: string } | { error: string } };
  'export-destinations:list': { args: []; result: ExportDestination[] };
  'export-destinations:save': { args: [destinations: ExportDestination[]]; result: { ok: true; destinations: ExportDestination[] } | { error: string } };
  'dialog:select-folder': { args: [options?: { title?: string }]; result: { path: string } | { canceled: true } };

  // ── Agent ────────────────────────────────────────────────
  'agent:launch': {
    args: [spaceId: string, selectedText: string, anchor: AgentAnchor, options?: { repo?: string; model?: string }];
    result: { agentId: string; sessionId: string } | { error: string };
  };
  'agent:launch-from-comment': {
    args: [spaceId: string, commentBody: string, quotedText: string, anchor: AgentAnchor, personaHandle: string, threadId: string | null];
    result: { agentId: string; sessionId: string } | { error: string };
  };
  'agent:list': { args: [spaceId: string]; result: AgentListItem[] };
  'agent:approve': { args: [agentId: string, requestId: string, approved: boolean]; result: void };
  'agent:respond-user-input': { args: [agentId: string, requestId: string, answer: string, wasFreeform: boolean]; result: void };
  'agent:respond-elicitation': {
    args: [agentId: string, requestId: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, unknown>];
    result: void;
  };
  'agent:abort': { args: [agentId: string]; result: void };
  'agent:open-cli': { args: [agentId: string]; result: { error?: string } };
  'agent:resolve-sandbox': {
    args: [agentId: string, requestId: string, decision: 'allow-once' | 'allow-for-session' | 'disable'];
    result: { ok: true } | { error: string };
  };
  'agent:quick-launch': {
    args: [prompt: string, personaHandle?: string, options?: {
      model?: string;
      attachments?: Array<{ path: string; displayName?: string }>;
      yolo?: boolean;
      remote?: boolean;
      /** Folder for this worker alone; the workspace folder when omitted. */
      workingDirectory?: string;
    }];
    result: { agentId: string; sessionId: string } | { error: string };
  };
  'agent:launch-document': {
    args: [spaceId: string, options?: { personaHandle?: string | null; promptOverride?: string }];
    result: { agentId: string; sessionId: string } | { error: string };
  };
  'agent:list-all': { args: []; result: AgentListAllItem[] };
  'agent:list-page': { args: [request?: AgentPageRequest]; result: AgentPage };
  'agent:pending-interactions': { args: []; result: AgentPendingInteractions };
  'agent:get': { args: [agentId: string]; result: AgentListAllItem | null };
  'agent:history-page': { args: [agentId: string, request?: PageRequest]; result: ChatHistoryPage };
  'agent:delete-session': { args: [agentId: string]; result: { ok: true } };
  'agent:launch-cloud': {
    args: [spaceId: string, prompt: string];
    result: { agentId: string; sessionId: string; jobId: string } | { error: string };
  };
  'agent:cloud-status': { args: [agentId: string]; result: CloudJobPollResult };
  'agent:get-history': { args: [agentId: string]; result: { events: unknown[]; restarted?: boolean } | { error: string } };
  'agent:set-yolo': { args: [agentId: string, enabled: boolean]; result: { ok: true } | { error: string } };
  'agent:enable-remote': { args: [agentId: string]; result: { enabled: boolean; remoteSteerable: boolean; url?: string } | { error: string } };
  'agent:disable-remote': { args: [agentId: string]; result: { ok: true } | { error: string } };
  'agent:get-remote-state': { args: [agentId: string]; result: { enabled: boolean; remoteSteerable: boolean; url?: string } | { error: string } };
  'agent:reset-remote': { args: [agentId: string]; result: { enabled: boolean; remoteSteerable: boolean; url?: string; changed: boolean } | { error: string } };

  // ── App-level remote ────────────────────────────────────
  'app:set-remote': {
    args: [enabled: boolean];
    result: { enabled: boolean; agents: Array<{ agentId: string; url?: string }> } | { error: string };
  };
  'app:get-remote-status': {
    args: [];
    result: { enabled: boolean; agents: Array<{ agentId: string; url?: string }> };
  };

  // ── CLI session ──────────────────────────────────────────
  'cli:launch-session': { args: []; result: { agentId: string; sessionId: string } | { error: string } };

  // ── Chat ─────────────────────────────────────────────────
  'chat:send-message': {
    args: [agentId: string, prompt: string, attachments?: Array<{ type: 'file'; path: string; displayName?: string }>];
    result: { error?: string; restarted?: boolean; messageId?: string };
  };
  'chat:set-model': { args: [agentId: string, model: string]; result: { error?: string } };

  // ── Sub-agents ───────────────────────────────────────────
  'subagent:read': { args: [parentAgentId: string, agentId: string]; result: SubagentInfo | null };
  'subagent:write': { args: [parentAgentId: string, agentId: string, message: string]; result: { success: boolean; error?: string } };
  'subagent:cancel': { args: [parentAgentId: string, agentId: string]; result: { success: boolean; error?: string } };

  // ── Window ───────────────────────────────────────────────
  'window:get-pinned': { args: []; result: boolean };

  // ── Skills ──────────────────────────────────────────────
  'skill:list': { args: []; result: Skill[] };
  'skill:read': { args: [skillId: string]; result: SkillContent | { error: string; message?: string } };
  'skill:write': { args: [skillId: string, frontmatter: Record<string, unknown>, body: string]; result: { success: boolean } | { error: string } };
  'skill:create': { args: [name: string]; result: Skill | { error: string; message: string } };
  'skill:create-from-prompt': { args: [description: string]; result: { agentId: string; sessionId: string } | { error: string } };
  'skill:delete': { args: [skillId: string]; result: { success: true } | { error: string; message: string } };
  'skill:open-folder': { args: [skillId: string]; result: void };
  'skill:invoke': { args: [input: SkillInvocationInput]; result: SkillInvocationResult | { error: string } };
  'skill:set-schedule': { args: [skillId: string, frequency: SkillScheduleFrequency, time: string, day: number | null, options?: ScheduleOptions]; result: Skill | { error: string; message: string } };
  'skill:schedule-sources': { args: []; result: Array<{ name: string }> };
  'skill:clear-schedule': { args: [skillId: string]; result: { success: true } | { error: string; message: string } };

  // ── Updates ──────────────────────────────────────────────
  'update:install': { args: []; result: void };
  'update:check': { args: []; result: void };
  'update:download': { args: []; result: void };
  'update:get-state': { args: []; result: UpdateState };
  'update:open-log': { args: []; result: { ok: true } | { error: string } };
}

// ---------------------------------------------------------------------------
// 2. Fire-and-forget messages — ipcRenderer.send / ipcMain.on
// ---------------------------------------------------------------------------

export interface IpcMessages {
  'window:renderer-ready': { args: [] };
  'lifecycle:flush-result': { args: [result: EditorFlushResult] };
  'window:hide': { args: [] };
  /** The renderer's reply to `window:request-hide` when it wants to stay open. */
  'window:keep-open': { args: [] };
  'window:expand': { args: [] };
  'window:collapse': { args: [] };
  'window:set-pinned': { args: [pinned: boolean] };
  'canvas-window:open': { args: [target: CanvasTarget] };
  'canvas-window:open-page': { args: [target: { kind: 'page'; spaceId: string; page: string; title: string }] };
  'canvas-window:update-title': { args: [title: string] };
  'canvas-window:theme-changed': { args: [theme: string] };
  'canvas-window:hide-ready': { args: [] };
  'settings-window:open': { args: [target?: SettingsTarget] };
}

/** Where Settings opens: a tab, or one agent on the Agents tab. */
export interface SettingsTarget {
  tab?: string;
  agent?: string;
}

// ---------------------------------------------------------------------------
// 3. Events — main → renderer via webContents.send
// ---------------------------------------------------------------------------

/**
 * What caused the main window to show or hide. The quick-start tour uses this
 * to tell "the user pressed the global hotkey" apart from "the user clicked the
 * tray icon", so it can check off each lesson only when it was really performed.
 */
export type WindowToggleSource = 'hotkey' | 'tray' | 'startup' | 'other';

/** Prompts that agents are blocked on, in the shape of the events that announced them. */
export interface AgentPendingInteractions {
  approvals: Array<IpcEvents['agent:approval-needed']>;
  userInputs: Array<IpcEvents['agent:user-input-requested']>;
  elicitations: Array<IpcEvents['agent:elicitation-requested']>;
  sandboxBlocks: Array<IpcEvents['agent:sandbox-blocked']>;
}

export interface IpcEvents {
  'lifecycle:flush-request': EditorFlushRequest;
  'lifecycle:flush-released': string;
  'chat:event': { agentId: string } & ChatEvent;
  'subagent:changed': { parentAgentId: string };
  'window:pinned-changed': { pinned: boolean };
  'canvas-window:load-target': CanvasTarget;
  'canvas-window:closed': void;
  'canvas-window:theme-changed': { theme: string };
  'settings:font-changed': { font: import('./fonts').FontChoice };
  'settings-window:refresh': SettingsTarget;
  'canvas-window:request-hide': void;
  'window:shown': { side: 'left' | 'right'; expanded: boolean; source: WindowToggleSource };
  'window:toggle': { source: WindowToggleSource };
  'workspace:committed': void;
  'workspace:changed': { path: string | null };
  'profiles:changed': ProfilesState;
  'workspace:git-sync-changed': GitSyncStatus;
  'agent:status-changed': { agentId: string; status: string; summary?: string; spaceId?: string; threadId?: string | null };
  'agent:approval-needed': {
    agentId: string;
    requestId: string;
    permissionKind: string;
    intention?: string;
    path?: string;
    /** Exactly what is being approved: the full command, URL, path, or MCP server, tool and arguments. */
    detail?: string;
    spaceId?: string;
    threadId?: string | null;
  };
  'agent:approval-resolved': { agentId: string; requestId: string; approved: boolean; spaceId?: string; threadId?: string | null };
  'agent:user-input-requested': { agentId: string; requestId: string; question: string; choices?: string[]; allowFreeform?: boolean; spaceId?: string; threadId?: string | null };
  'agent:user-input-resolved': { agentId: string; requestId: string; answer: string; wasFreeform: boolean; spaceId?: string; threadId?: string | null };
  'agent:elicitation-requested': { agentId: string; requestId: string; message: string; requestedSchema?: ElicitationSchema; mode?: 'form' | 'url'; url?: string; elicitationSource?: string; spaceId?: string; threadId?: string | null };
  'agent:elicitation-resolved': { agentId: string; requestId: string; action: 'accept' | 'decline' | 'cancel'; content?: Record<string, ElicitationFieldValue>; spaceId?: string; threadId?: string | null };
  'agent:sandbox-blocked': {
    agentId: string;
    requestId: string;
    source: 'permission' | 'pre-tool' | 'post-tool-shell';
    kind: 'read' | 'write' | 'shell' | 'mcp' | 'url' | 'web-fetch';
    toolName?: string;
    target: string;
    intention?: string;
    allowedDecisions?: Array<'allow-once' | 'allow-for-session' | 'disable'>;
    layer?: SandboxLayer;
    /** Handle of the persona that launched this agent. Used by the renderer
     *  to open the persona editor on "Edit sandbox config". */
    personaHandle?: string;
    spaceId?: string;
    threadId?: string | null;
  };
  /** Companion to `agent:sandbox-blocked`. Broadcast to ALL renderer windows
   *  on resolution so any window that rendered the block panel can dismiss it
   *  when the user resolved it from another window (e.g. canvas → main app). */
  'agent:sandbox-resolved': {
    agentId: string;
    requestId: string;
    decision: 'allow-once' | 'allow-for-session' | 'disable' | 'deny';
    spaceId?: string;
    threadId?: string | null;
  };
  'agent:completed': { agentId: string; summary: string };
  'agent:yolo-changed': { agentId: string; enabled: boolean };
  'agent:remote-changed': { agentId: string; enabled: boolean; remoteSteerable: boolean; url?: string };
  'app:remote-changed': { enabled: boolean; agents: Array<{ agentId: string; url?: string }> };
  'notification:approval-clicked': { agentId: string };
  'agent:presence-started': { agentId: string; spaceId: string; persona: { name: string; handle: string }; anchor: AgentAnchor; threadId?: string };
  'agent:presence-ended': { agentId: string; spaceId: string };
  'agent:reply-ready': { agentId: string; spaceId: string; threadId: string | null; body: string };
  'canvas-artifact:published': { spaceId: string; artifactId: string; title: string };
  'canvas:content-updated': { spaceId: string; content: string };
  'space:processed': { spaceId: string };
  'space:title-updated': { spaceId: string; title: string };
  'space:deleted': { spaceId: string };
  'space:index-changed': { error?: string };
  'space:recurrence': { spaceId: string; result: RecurrenceResult };
  'space:recurrence-applied': { spaceId: string };
  'space:recall': { spaceId: string; match: RecallMatch };
  'skills:changed': void;
  'update:state-changed': UpdateState;
  'auth:changed': CopilotAuthState;
  'auth:sign-in-progress': GitHubSignInProgress;
}

// ---------------------------------------------------------------------------
// Utility types — will be consumed by typed preload / handler wrappers
// ---------------------------------------------------------------------------

/** Extract the channel names for each category */
export type IpcCommandChannel = keyof IpcCommands;
export type IpcMessageChannel = keyof IpcMessages;
export type IpcEventChannel = keyof IpcEvents;

/** Extract args tuple for a command */
export type IpcCommandArgs<C extends IpcCommandChannel> = IpcCommands[C]['args'];

/** Extract return type for a command */
export type IpcCommandResult<C extends IpcCommandChannel> = IpcCommands[C]['result'];

/** Extract args tuple for a fire-and-forget message */
export type IpcMessageArgs<C extends IpcMessageChannel> = IpcMessages[C]['args'];

/** Extract payload for a main→renderer event */
export type IpcEventPayload<C extends IpcEventChannel> = IpcEvents[C];
