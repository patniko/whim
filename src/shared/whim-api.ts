/*
 * whim's renderer-facing API surface, defined once and shared by every
 * transport that carries it.
 *
 * This used to live inside preload.ts, which meant it was only reachable
 * from Electron. The web remote had to reimplement a subset by hand, and the
 * two drifted: the browser build silently lacked capabilities the desktop had
 * gained. Defining the surface here and injecting the transport removes the
 * possibility of that drift.
 */
import type {
  IpcCommandArgs,
  IpcCommandResult,
  IpcEventPayload,
  AgentPersona,
  CliToolDefinition,
  CustomMcpServer,
  SandboxPolicy,
  HotkeyConfig,
  WebRemoteInterface,
  WebRemoteBindSelection,
  WebRemoteState,
  WebRemoteTlsMode,
} from './ipc-contract';
import type { ChatEvent } from './chat-types';
import type { ScheduleOptions } from './skill-schedule';
import type { AgentAnchor, RecurrenceResult, RecallMatch, Skill, SkillContent, SkillScheduleFrequency, CanvasTarget, UpdateState, CanvasAgentStateSnapshot, ExportFormat, ExportDestination } from './types';


/**
 * The complete set of runtime capabilities the API surface needs.
 *
 * Electron's `ipcRenderer` satisfies this directly; the web remote satisfies
 * it over HTTP and a WebSocket. Keeping the surface itself transport-agnostic
 * means the desktop bridge and the browser bridge cannot drift apart — there
 * is only one definition of what whim's API *is*.
 */
export interface IpcTransport {
  invoke(channel: string, ...args: any[]): Promise<any>;
  send(channel: string, ...args: any[]): void;
  on(channel: string, listener: (event: unknown, ...args: any[]) => void): void;
  removeListener(channel: string, listener: (event: unknown, ...args: any[]) => void): void;
  /** `process.platform` on the desktop; the host platform's best guess on web. */
  platform: string;
}
// ---------------------------------------------------------------------------
// Typed API interfaces — exported so the renderer can declare window.whimAPI
// ---------------------------------------------------------------------------

export interface SubagentAPI {
  list(parentAgentId: string): Promise<IpcCommandResult<'subagent:list'>>;
  listPersisted(parentAgentId: string): Promise<any[]>;
  read(parentAgentId: string, agentId: string): Promise<IpcCommandResult<'subagent:read'>>;
  write(parentAgentId: string, agentId: string, message: string): Promise<IpcCommandResult<'subagent:write'>>;
  cancel(parentAgentId: string, agentId: string): Promise<IpcCommandResult<'subagent:cancel'>>;
  onChanged(parentAgentId: string, callback: () => void): () => void;
}

export interface WhimAPI {
  getStorageStatus(): Promise<import('./ipc-contract').StorageStatus>;
  rendererReady(): void;
  onEditorFlushRequest(callback: (request: import('./ipc-contract').EditorFlushRequest) => void): () => void;
  onEditorFlushReleased(callback: (token: string) => void): () => void;
  respondEditorFlush(result: import('./ipc-contract').EditorFlushResult): void;
  // ── Spaces ──────────────────────────────────────────────
  create(input: IpcCommandArgs<'space:create'>[0]): Promise<IpcCommandResult<'space:create'>>;
  list(): Promise<IpcCommandResult<'space:list'>>;
  listSpacePage(request?: import('./paging').SpacePageRequest): Promise<IpcCommandResult<'space:list-page'>>;
  getSpace(id: string): Promise<IpcCommandResult<'space:get'>>;
  listEventPage(request?: import('./paging').PageRequest): Promise<IpcCommandResult<'space:events-page'>>;
  listActivityPage(request?: import('./paging').ActivityPageRequest): Promise<IpcCommandResult<'activity:list-page'>>;
  update(id: string, updates: IpcCommandArgs<'space:update'>[1]): Promise<IpcCommandResult<'space:update'>>;
  delete(id: string): Promise<IpcCommandResult<'space:delete'>>;
  dismissRecurrence(id: string): Promise<IpcCommandResult<'space:dismiss-recurrence'>>;
  listEvents(limit?: number): Promise<IpcCommandResult<'space:events'>>;
  activityStats(windowDays?: number): Promise<IpcCommandResult<'activity:stats'>>;
  resolveDate(dateText: string): Promise<IpcCommandResult<'space:resolve-date'>>;
  classifyInput(text: string): Promise<IpcCommandResult<'space:classify'>>;
  searchSpaces(query: string): Promise<IpcCommandResult<'space:search'>>;
  unarchive(id: string): Promise<IpcCommandResult<'space:unarchive'>>;
  summarizeTitle(canvasContent: string): Promise<IpcCommandResult<'space:summarize-title'>>;

  // ── Voice ────────────────────────────────────────────────
  transcribe(audioData: number[]): Promise<IpcCommandResult<'voice:transcribe'>>;

  // ── Settings ─────────────────────────────────────────────
  getSetting(key: string): Promise<any>;
  listInstalledFonts(): Promise<IpcCommandResult<'fonts:list'>>;
  setSetting(key: string, value: string): Promise<IpcCommandResult<'settings:set'>>;
  getWebRemoteState(): Promise<WebRemoteState>;
  setWebRemoteEnabled(enabled: boolean): Promise<WebRemoteState>;
  setWebRemoteConfig(config: {
    port?: number;
    selections?: WebRemoteBindSelection[];
    tlsMode?: WebRemoteTlsMode;
    tlsCertPath?: string;
    tlsKeyPath?: string;
    allowedHosts?: string[];
  }): Promise<WebRemoteState | { error: string }>;
  regenerateWebRemoteToken(): Promise<WebRemoteState>;
  revokeWebRemoteDevice(deviceId: string): Promise<WebRemoteState>;
  listWebRemoteInterfaces(): Promise<WebRemoteInterface[]>;

  // ── Hotkeys ──────────────────────────────────────────────
  getHotkeys(): Promise<IpcCommandResult<'hotkeys:get'>>;
  setHotkey(key: string, accelerator: string): Promise<IpcCommandResult<'hotkeys:set'>>;
  resetHotkeys(key?: string): Promise<IpcCommandResult<'hotkeys:reset'>>;
  getToggleShortcutStatus(): Promise<IpcCommandResult<'hotkeys:toggle-status'>>;

  // ── GitHub account / Models ──────────────────────────────
  getAuthState(): Promise<IpcCommandResult<'auth:get-state'>>;
  signInToGitHub(method: IpcCommandArgs<'auth:sign-in'>[0]): Promise<IpcCommandResult<'auth:sign-in'>>;
  cancelGitHubSignIn(): Promise<IpcCommandResult<'auth:cancel-sign-in'>>;
  signOutOfGitHub(): Promise<IpcCommandResult<'auth:sign-out'>>;
  onAuthChanged(callback: (state: IpcEventPayload<'auth:changed'>) => void): () => void;
  onSignInProgress(callback: (progress: IpcEventPayload<'auth:sign-in-progress'>) => void): () => void;
  listModels(): Promise<IpcCommandResult<'models:list'>>;
  listModelsDetailed(): Promise<IpcCommandResult<'models:list-detailed'>>;

  // ── Personas ─────────────────────────────────────────────
  listPersonas(): Promise<IpcCommandResult<'personas:list'>>;
  savePersonas(personas: AgentPersona[]): Promise<IpcCommandResult<'personas:save'>>;

  // ── MCP servers ──────────────────────────────────────────
  listDiscoveredMcp(): Promise<IpcCommandResult<'mcp:list-discovered'>>;
  listCustomMcp(): Promise<IpcCommandResult<'mcp:list-custom'>>;
  saveCustomMcp(servers: CustomMcpServer[]): Promise<IpcCommandResult<'mcp:save-custom'>>;

  // ── CLI tools ────────────────────────────────────────────
  listCliTools(): Promise<IpcCommandResult<'cli-tools:list'>>;
  saveCliTools(tools: CliToolDefinition[]): Promise<IpcCommandResult<'cli-tools:save'>>;
  // ── Sandbox default policy ───────────────────────────────
  getSandboxDefaultPolicy(): Promise<IpcCommandResult<'sandbox:get-default'>>;
  saveSandboxDefaultPolicy(policy: SandboxPolicy): Promise<IpcCommandResult<'sandbox:save-default'>>;
  openSandboxConfigPreview(policy: SandboxPolicy): Promise<IpcCommandResult<'sandbox:open-config-preview'>>;

  // ── Sessions ─────────────────────────────────────────────
  launchSession(spaceId: string): Promise<IpcCommandResult<'session:launch'>>;
  getActiveSessions(): Promise<IpcCommandResult<'session:active-spaces'>>;

  // ── Workspace / Shell ────────────────────────────────────
  selectWorkspace(): Promise<IpcCommandResult<'workspace:select'>>;
  clearWorkspace(): Promise<IpcCommandResult<'workspace:clear'>>;
  openPath(folderPath: string): Promise<IpcCommandResult<'shell:openPath'>>;
  openExternal(url: string): Promise<IpcCommandResult<'shell:openExternal'>>;

  // ── Workspace profiles ───────────────────────────────────
  listProfiles(): Promise<IpcCommandResult<'profiles:list'>>;
  addProfile(): Promise<IpcCommandResult<'profiles:add'>>;
  activateProfile(id: string): Promise<IpcCommandResult<'profiles:activate'>>;
  cycleProfile(): Promise<IpcCommandResult<'profiles:cycle'>>;
  updateProfile(id: string, patch: { name?: string | null; tint?: string | null }): Promise<IpcCommandResult<'profiles:update'>>;
  removeProfile(id: string): Promise<IpcCommandResult<'profiles:remove'>>;
  onProfilesChanged(callback: (state: IpcEventPayload<'profiles:changed'>) => void): () => void;

  // ── Git sync ────────────────────────────────────────────
  gitSyncStatus(): Promise<IpcCommandResult<'workspace:git-status'>>;
  gitPush(): Promise<IpcCommandResult<'workspace:git-push'>>;
  gitPull(): Promise<IpcCommandResult<'workspace:git-pull'>>;
  onGitSyncChanged(callback: (status: IpcEventPayload<'workspace:git-sync-changed'>) => void): () => void;

  // ── Canvas ───────────────────────────────────────────────
  readCanvas(spaceId: string): Promise<IpcCommandResult<'canvas:read'>>;
  canvasHasContent(spaceId: string): Promise<IpcCommandResult<'canvas:has-content'>>;
  writeCanvas(...args: IpcCommandArgs<'canvas:write'>): Promise<IpcCommandResult<'canvas:write'>>;
  closeCanvas(...args: IpcCommandArgs<'canvas:close'>): Promise<IpcCommandResult<'canvas:close'>>;
  canvasHistory(spaceId: string): Promise<IpcCommandResult<'canvas:history'>>;
  canvasRestore(spaceId: string, sha: string): Promise<IpcCommandResult<'canvas:restore'>>;
  canvasPreviewVersion(spaceId: string, sha: string): Promise<IpcCommandResult<'canvas:preview-version'>>;
  readActivityLog(spaceId: string): Promise<{ events: any[]; error?: string }>;
  pasteFile(spaceId: string, filename: string, dataArray: number[]): Promise<IpcCommandResult<'canvas:paste-file'>>;
  readFile(spaceId: string, relativePath: string): Promise<{ data?: number[]; mimeType?: string; error?: string }>;
  openSpaceFolder(spaceId: string): Promise<void>;
  /** Live state of comment-thread agents in a space, for rehydrating a (re)mounted canvas. */
  getCanvasAgentState(spaceId: string): Promise<CanvasAgentStateSnapshot[]>;

  // ── Canvas export / sharing ──────────────────────────────
  exportCanvas(spaceId: string, format: ExportFormat): Promise<IpcCommandResult<'canvas:export'>>;
  shareCanvas(spaceId: string, format: ExportFormat): Promise<IpcCommandResult<'canvas:share'>>;
  exportCanvasToDestination(spaceId: string, destinationId: string, format?: ExportFormat): Promise<IpcCommandResult<'canvas:export-to-destination'>>;
  /** Published canvas artifacts for a space. */
  listCanvasArtifacts(spaceId: string): Promise<IpcCommandResult<'canvas-artifact:list'>>;
  /** Published canvas artifacts across every space the user has not completed. */
  listAllCanvasArtifacts(spaceIds?: string[]): Promise<IpcCommandResult<'canvas-artifact:list-all'>>;
  /** Open a published canvas artifact in its own window. */
  openCanvasArtifact(spaceId: string, artifactId: string): Promise<IpcCommandResult<'canvas-artifact:open'>>;
  listExportDestinations(): Promise<IpcCommandResult<'export-destinations:list'>>;
  saveExportDestinations(destinations: ExportDestination[]): Promise<IpcCommandResult<'export-destinations:save'>>;
  selectFolder(options?: { title?: string }): Promise<IpcCommandResult<'dialog:select-folder'>>;

  // ── Agent ────────────────────────────────────────────────
  launchAgent(spaceId: string, selectedText: string, anchor: AgentAnchor, options?: { repo?: string; model?: string }): Promise<IpcCommandResult<'agent:launch'>>;
  launchDocumentAgent(spaceId: string, options?: { personaHandle?: string | null; promptOverride?: string }): Promise<IpcCommandResult<'agent:launch-document'>>;
  launchCommentAgent(spaceId: string, commentBody: string, quotedText: string, anchor: AgentAnchor, personaHandle: string, threadId: string | null): Promise<IpcCommandResult<'agent:launch-from-comment'>>;
  listAgents(spaceId: string): Promise<IpcCommandResult<'agent:list'>>;
  approveAgent(agentId: string, requestId: string, approved: boolean): Promise<IpcCommandResult<'agent:approve'>>;
  respondToUserInput(agentId: string, requestId: string, answer: string, wasFreeform: boolean): Promise<IpcCommandResult<'agent:respond-user-input'>>;
  respondToElicitation(agentId: string, requestId: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, unknown>): Promise<IpcCommandResult<'agent:respond-elicitation'>>;
  resolveSandboxBlock(agentId: string, requestId: string, decision: 'allow-once' | 'allow-for-session' | 'disable'): Promise<IpcCommandResult<'agent:resolve-sandbox'>>;
  disableSandbox(agentId: string): Promise<{ ok?: boolean; error?: string }>;
  abortAgent(agentId: string): Promise<IpcCommandResult<'agent:abort'>>;
  openAgentCli(agentId: string): Promise<IpcCommandResult<'agent:open-cli'>>;
  quickLaunchAgent(prompt: string, personaHandle?: string): Promise<IpcCommandResult<'agent:quick-launch'>>;
  listAllAgents(): Promise<IpcCommandResult<'agent:list-all'>>;
  listAgentPage(request?: import('./paging').AgentPageRequest): Promise<IpcCommandResult<'agent:list-page'>>;
  /** Every prompt still waiting for the user, across all agents. */
  getPendingInteractions(): Promise<IpcCommandResult<'agent:pending-interactions'>>;
  getAgent(agentId: string): Promise<IpcCommandResult<'agent:get'>>;
  getAgentHistoryPage(agentId: string, request?: import('./paging').PageRequest): Promise<IpcCommandResult<'agent:history-page'>>;
  deleteAgentSession(agentId: string): Promise<IpcCommandResult<'agent:delete-session'>>;
  launchCloudAgent(spaceId: string, prompt: string): Promise<IpcCommandResult<'agent:launch-cloud'>>;
  getCloudJobStatus(agentId: string): Promise<IpcCommandResult<'agent:cloud-status'>>;
  getAgentHistory(agentId: string): Promise<IpcCommandResult<'agent:get-history'>>;
  getAgentWorkingDir(agentId: string): Promise<string | null>;
  setAgentYolo(agentId: string, enabled: boolean): Promise<IpcCommandResult<'agent:set-yolo'>>;
  enableRemote(agentId: string): Promise<IpcCommandResult<'agent:enable-remote'>>;
  disableRemote(agentId: string): Promise<IpcCommandResult<'agent:disable-remote'>>;
  getAgentRemoteState(agentId: string): Promise<IpcCommandResult<'agent:get-remote-state'>>;
  resetAgentRemote(agentId: string): Promise<IpcCommandResult<'agent:reset-remote'>>;

  // ── App-level remote ────────────────────────────────────
  setAppRemote(enabled: boolean): Promise<IpcCommandResult<'app:set-remote'>>;
  getAppRemoteStatus(): Promise<IpcCommandResult<'app:get-remote-status'>>;
  onAppRemoteChanged(callback: (data: { enabled: boolean; agents: Array<{ agentId: string; url?: string }> }) => void): () => void;

  // ── CLI session ──────────────────────────────────────────
  launchCliSession(): Promise<IpcCommandResult<'cli:launch-session'>>;

  // ── Chat ─────────────────────────────────────────────────
  sendChatMessage(agentId: string, prompt: string, attachments?: Array<{ type: 'file'; path: string }>): Promise<IpcCommandResult<'chat:send-message'>>;
  setChatModel(agentId: string, model: string): Promise<IpcCommandResult<'chat:set-model'>>;
  onChatEvent(agentId: string, callback: (event: ChatEvent) => void): () => void;

  // ── Sub-agents ───────────────────────────────────────────
  subagentAPI: SubagentAPI;

  // ── Window (fire-and-forget) ─────────────────────────────
  hideWindow(): void;
  /** Answer `onRequestHide` by keeping the window open, e.g. over a draft. */
  keepWindowOpen(): void;
  expandWindow(): void;
  collapseWindow(): void;
  getPinned(): Promise<IpcCommandResult<'window:get-pinned'>>;
  setPinned(pinned: boolean): void;
  onPinnedChanged(callback: (pinned: boolean) => void): () => void;

  // ── Canvas popout window ─────────────────────────────────
  openCanvasWindow(target: CanvasTarget): void;
  openNewCanvasWindow(target: CanvasTarget): void;
  onLoadCanvasTarget(callback: (target: CanvasTarget) => void): () => void;
  onCanvasWindowClosed(callback: () => void): () => void;
  updateCanvasWindowTitle(title: string): void;
  setCanvasAlwaysOnTop(pinned: boolean): void;
  getCanvasAlwaysOnTop(): Promise<boolean>;
  notifyCanvasThemeChanged(theme: string): void;
  onCanvasThemeChanged(callback: (theme: string) => void): () => void;
  onFontChanged(callback: (font: string) => void): () => void;
  onCanvasRequestHide(callback: () => void): () => void;
  canvasHideReady(): void;
  openAgentChatInPanel(data: { agentId: string; agentPrompt: string; agentStatus: string; agentSource?: 'sdk' | 'cli'; spaceId?: string }): void;
  onOpenAgentChatInPanel(callback: (data: { agentId: string; agentPrompt: string; agentStatus: string; agentSource?: 'sdk' | 'cli'; spaceId?: string }) => void): () => void;

  /** Cross-window: ask the main window to focus its Agents tab and open the
   *  sandbox section of the persona editor for the given personaHandle.
   *  Used by canvas worker-tile sandbox blocks so the user can edit the
   *  sandbox config without context-switching out of the demo flow. */
  openPersonaSandboxEditor(personaHandle: string): void;
  onOpenPersonaSandboxEditor(callback: (data: { personaHandle: string }) => void): () => void;

  // ── Canvas child pages ──────────────────────────────────
  createPage(spaceId: string, pageName: string): Promise<{ success: boolean; page: string; error?: string }>;
  readPage(spaceId: string, pageName: string): Promise<{ content: string; error?: string }>;
  writePage(...args: IpcCommandArgs<'canvas:write-page'>): Promise<IpcCommandResult<'canvas:write-page'>>;
  closePage(...args: IpcCommandArgs<'canvas:close-page'>): Promise<IpcCommandResult<'canvas:close-page'>>;
  listPages(spaceId: string): Promise<{ pages: string[]; error?: string }>;
  openPageWindow(target: { kind: 'page'; spaceId: string; page: string; title: string }): void;
  openLink(spaceId: string, url: string): Promise<{ action: string; error?: string }>;
  resolveLink(spaceId: string, url: string): Promise<IpcCommandResult<'canvas:resolve-link'>>;

  // ── Settings popout window ──────────────────────────────
  openSettingsWindow(): void;
  /** Fired on the settings window when it's re-shown, so it can reload
   *  every setting instead of displaying state cached at app start. */
  onSettingsRefresh(callback: () => void): () => void;
  /** Fired on every window when the hotkey config changes. */
  onHotkeysChanged(callback: () => void): () => void;

  // ── Window / workspace events ────────────────────────────
  onWindowShown(callback: (data: IpcEventPayload<'window:shown'>) => void): () => void;
  onWindowToggle(callback: (data: IpcEventPayload<'window:toggle'>) => void): () => void;
  onRequestHide(callback: () => void): () => void;
  onWorkspaceCommitted(callback: () => void): () => void;
  onWorkspaceChanged(callback: (path: string | null) => void): () => void;
  onSpaceTitleUpdated(callback: (data: IpcEventPayload<'space:title-updated'>) => void): () => void;
  onSpaceDeleted(callback: (data: IpcEventPayload<'space:deleted'>) => void): () => void;
  onSpaceIndexChanged(callback: (data: IpcEventPayload<'space:index-changed'>) => void): () => void;

  // ── Agent events ─────────────────────────────────────────
  onAgentStatusChanged(callback: (data: IpcEventPayload<'agent:status-changed'>) => void): () => void;
  onAgentApprovalNeeded(callback: (data: IpcEventPayload<'agent:approval-needed'>) => void): () => void;
  onAgentApprovalResolved(callback: (data: IpcEventPayload<'agent:approval-resolved'>) => void): () => void;
  onAgentUserInputRequested(callback: (data: IpcEventPayload<'agent:user-input-requested'>) => void): () => void;
  onAgentUserInputResolved(callback: (data: IpcEventPayload<'agent:user-input-resolved'>) => void): () => void;
  onAgentElicitationRequested(callback: (data: IpcEventPayload<'agent:elicitation-requested'>) => void): () => void;
  onAgentElicitationResolved(callback: (data: IpcEventPayload<'agent:elicitation-resolved'>) => void): () => void;
  onAgentSandboxBlocked(callback: (data: IpcEventPayload<'agent:sandbox-blocked'>) => void): () => void;
  onAgentSandboxResolved(callback: (data: IpcEventPayload<'agent:sandbox-resolved'>) => void): () => void;
  onAgentCompleted(callback: (data: IpcEventPayload<'agent:completed'>) => void): () => void;
  onAgentYoloChanged(callback: (data: IpcEventPayload<'agent:yolo-changed'>) => void): () => void;
  onAgentRemoteChanged(callback: (data: IpcEventPayload<'agent:remote-changed'>) => void): () => void;
  onNotificationApprovalClicked(callback: (data: IpcEventPayload<'notification:approval-clicked'>) => void): () => void;
  onAgentPresenceStarted(callback: (data: IpcEventPayload<'agent:presence-started'>) => void): () => void;
  onAgentPresenceEnded(callback: (data: IpcEventPayload<'agent:presence-ended'>) => void): () => void;
  onAgentReplyReady(callback: (data: IpcEventPayload<'agent:reply-ready'>) => void): () => void;
  onCanvasContentUpdated(callback: (data: IpcEventPayload<'canvas:content-updated'>) => void): () => void;
  /** Fires when a run publishes or updates an artifact. */
  onCanvasArtifactPublished(callback: (data: IpcEventPayload<'canvas-artifact:published'>) => void): () => void;

  // ── Space events ────────────────────────────────────────
  onSpaceProcessed(callback: (id: string) => void): () => void;
  onRecurrenceResult(callback: (spaceId: string, result: RecurrenceResult) => void): () => void;
  onRecurrenceApplied(callback: (spaceId: string) => void): () => void;
  onRecallHint(callback: (spaceId: string, match: RecallMatch) => void): () => void;

  // ── Skills ──────────────────────────────────────────────
  listSkills(): Promise<IpcCommandResult<'skill:list'>>;
  readSkill(skillId: string): Promise<IpcCommandResult<'skill:read'>>;
  writeSkill(skillId: string, frontmatter: Record<string, unknown>, body: string): Promise<IpcCommandResult<'skill:write'>>;
  createSkill(name: string): Promise<IpcCommandResult<'skill:create'>>;
  createSkillFromPrompt(description: string): Promise<IpcCommandResult<'skill:create-from-prompt'>>;
  deleteSkill(skillId: string): Promise<IpcCommandResult<'skill:delete'>>;
  openSkillFolder(skillId: string): Promise<IpcCommandResult<'skill:open-folder'>>;
  createSpaceFromSkill(skillId: string): Promise<IpcCommandResult<'skill:create-space'>>;
  launchSkill(skillId: string): Promise<IpcCommandResult<'skill:launch'>>;
  invokeSkill(input: IpcCommandArgs<'skill:invoke'>[0]): Promise<IpcCommandResult<'skill:invoke'>>;
  setSkillSchedule(skillId: string, frequency: SkillScheduleFrequency, time: string, day: number | null, options?: ScheduleOptions): Promise<IpcCommandResult<'skill:set-schedule'>>;
  listSkillScheduleSources(): Promise<IpcCommandResult<'skill:schedule-sources'>>;
  clearSkillSchedule(skillId: string): Promise<IpcCommandResult<'skill:clear-schedule'>>;
  setSkillCanvas(skillId: string, canvas: string | null, spaceMode: 'new' | 'reuse' | null): Promise<IpcCommandResult<'skill:set-canvas'>>;
  onSkillsChanged(callback: () => void): () => void;

  // ── Updates ──────────────────────────────────────────────
  onUpdateStateChanged(callback: (state: UpdateState) => void): () => void;
  installUpdate(): Promise<void>;
  checkForUpdate(): Promise<void>;
  downloadUpdate(): Promise<void>;
  getUpdateState(): Promise<UpdateState>;
  openUpdateLog(): Promise<{ ok: true } | { error: string }>;

  // ── Platform ─────────────────────────────────────────────
  getPlatform(): string;
}

// ---------------------------------------------------------------------------
// Implementation — runtime behavior is identical to the original
// ---------------------------------------------------------------------------


/**
 * Build the API object the renderer sees as `window.whimAPI`.
 *
 * The body below is a near-verbatim map of method name to IPC channel. It is
 * deliberately mechanical: anything clever belongs in the main process, behind
 * a channel, where both transports get it for free.
 */
export function createWhimAPI(transport: IpcTransport): WhimAPI {
  // Named `ipcRenderer` so the mapping below reads exactly as it does in a
  // preload script, and so this file stays a boring one-to-one translation.
  const ipcRenderer = {
    invoke: (channel: string, ...args: any[]) => transport.invoke(channel, ...args),
    send: (channel: string, ...args: any[]) => transport.send(channel, ...args),
    on: (channel: string, listener: (event: unknown, ...args: any[]) => void) => transport.on(channel, listener),
    removeListener: (channel: string, listener: (event: unknown, ...args: any[]) => void) =>
      transport.removeListener(channel, listener),
  };
  /** Listen for an event until the returned function is called. */
  function subscribe<Args extends unknown[]>(channel: string, callback: (...args: Args) => void): () => void {
    const listener = (_event: unknown, ...args: any[]) => callback(...(args as Args));
    ipcRenderer.on(channel, listener);
    return () => { ipcRenderer.removeListener(channel, listener); };
  }
  const api: WhimAPI = {
    getStorageStatus: () => ipcRenderer.invoke('storage:status'),
    rendererReady: () => ipcRenderer.send('window:renderer-ready'),
    onEditorFlushRequest: callback => subscribe('lifecycle:flush-request', callback),
    respondEditorFlush: result => ipcRenderer.send('lifecycle:flush-result', result),
    onEditorFlushReleased: callback => subscribe('lifecycle:flush-released', callback),
    // ── Spaces ──────────────────────────────────────────────
    create: (input) =>
      ipcRenderer.invoke('space:create', input),
    list: () => ipcRenderer.invoke('space:list'),
    listSpacePage: (request) => ipcRenderer.invoke('space:list-page', request),
    getSpace: (id) => ipcRenderer.invoke('space:get', id),
    listEventPage: (request) => ipcRenderer.invoke('space:events-page', request),
    listActivityPage: (request) => ipcRenderer.invoke('activity:list-page', request),
    update: (id, updates) =>
      ipcRenderer.invoke('space:update', id, updates),
    delete: (id) => ipcRenderer.invoke('space:delete', id),
    dismissRecurrence: (id) => ipcRenderer.invoke('space:dismiss-recurrence', id),
    listEvents: (limit?) => ipcRenderer.invoke('space:events', limit),
    activityStats: (windowDays?) => ipcRenderer.invoke('activity:stats', windowDays),
    resolveDate: (dateText) => ipcRenderer.invoke('space:resolve-date', dateText),
    classifyInput: (text) => ipcRenderer.invoke('space:classify', text),
    searchSpaces: (query) => ipcRenderer.invoke('space:search', query),
    unarchive: (id) => ipcRenderer.invoke('space:unarchive', id),
    summarizeTitle: (canvasContent) => ipcRenderer.invoke('space:summarize-title', canvasContent),

    // ── Voice ────────────────────────────────────────────────
    transcribe: (audioData) => ipcRenderer.invoke('voice:transcribe', audioData),

    // ── Settings ─────────────────────────────────────────────
    getSetting: (key) => ipcRenderer.invoke('settings:get', key),
    setSetting: (key, value) => ipcRenderer.invoke('settings:set', key, value),
    listInstalledFonts: () => ipcRenderer.invoke('fonts:list'),
    getWebRemoteState: () => ipcRenderer.invoke('web-remote:get-state'),
    setWebRemoteEnabled: (enabled) => ipcRenderer.invoke('web-remote:set-enabled', enabled),
    setWebRemoteConfig: (config) => ipcRenderer.invoke('web-remote:set-config', config),
    regenerateWebRemoteToken: () => ipcRenderer.invoke('web-remote:regenerate-token'),
    revokeWebRemoteDevice: (deviceId) => ipcRenderer.invoke('web-remote:revoke-device', deviceId),
    listWebRemoteInterfaces: () => ipcRenderer.invoke('web-remote:list-interfaces'),

    // ── Hotkeys ──────────────────────────────────────────────
    getHotkeys: () => ipcRenderer.invoke('hotkeys:get'),
    setHotkey: (key, accelerator) => ipcRenderer.invoke('hotkeys:set', key, accelerator),
    resetHotkeys: (key) => ipcRenderer.invoke('hotkeys:reset', key),
    getToggleShortcutStatus: () => ipcRenderer.invoke('hotkeys:toggle-status'),

    // ── GitHub account / Models ──────────────────────────────
    getAuthState: () => ipcRenderer.invoke('auth:get-state'),
    signInToGitHub: (method) => ipcRenderer.invoke('auth:sign-in', method),
    cancelGitHubSignIn: () => ipcRenderer.invoke('auth:cancel-sign-in'),
    signOutOfGitHub: () => ipcRenderer.invoke('auth:sign-out'),
    onAuthChanged: (callback) => subscribe('auth:changed', callback),
    onSignInProgress: (callback) => subscribe('auth:sign-in-progress', callback),
    listModels: () => ipcRenderer.invoke('models:list'),
    listModelsDetailed: () => ipcRenderer.invoke('models:list-detailed'),

    // ── Personas ─────────────────────────────────────────────
    listPersonas: () => ipcRenderer.invoke('personas:list'),
    savePersonas: (personas) => ipcRenderer.invoke('personas:save', personas),

    // ── MCP servers ──────────────────────────────────────────
    listDiscoveredMcp: () => ipcRenderer.invoke('mcp:list-discovered'),
    listCustomMcp: () => ipcRenderer.invoke('mcp:list-custom'),
    saveCustomMcp: (servers) => ipcRenderer.invoke('mcp:save-custom', servers),

    // ── CLI tools ────────────────────────────────────────────
    listCliTools: () => ipcRenderer.invoke('cli-tools:list'),
    saveCliTools: (tools) => ipcRenderer.invoke('cli-tools:save', tools),
    getSandboxDefaultPolicy: () => ipcRenderer.invoke('sandbox:get-default'),
    saveSandboxDefaultPolicy: (policy) => ipcRenderer.invoke('sandbox:save-default', policy),
    openSandboxConfigPreview: (policy) => ipcRenderer.invoke('sandbox:open-config-preview', policy),

    // ── Sessions ─────────────────────────────────────────────
    launchSession: (spaceId) => ipcRenderer.invoke('session:launch', spaceId),
    getActiveSessions: () => ipcRenderer.invoke('session:active-spaces'),

    // ── Workspace / Shell ────────────────────────────────────
    selectWorkspace: () => ipcRenderer.invoke('workspace:select'),
    clearWorkspace: () => ipcRenderer.invoke('workspace:clear'),
    openPath: (folderPath) => ipcRenderer.invoke('shell:openPath', folderPath),
    openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

    // ── Workspace profiles ───────────────────────────────────
    listProfiles: () => ipcRenderer.invoke('profiles:list'),
    addProfile: () => ipcRenderer.invoke('profiles:add'),
    activateProfile: (id) => ipcRenderer.invoke('profiles:activate', id),
    cycleProfile: () => ipcRenderer.invoke('profiles:cycle'),
    updateProfile: (id, patch) => ipcRenderer.invoke('profiles:update', id, patch),
    removeProfile: (id) => ipcRenderer.invoke('profiles:remove', id),
    onProfilesChanged: (callback) => subscribe('profiles:changed', callback),

    // ── Git sync ────────────────────────────────────────────
    gitSyncStatus: () => ipcRenderer.invoke('workspace:git-status'),
    gitPush: () => ipcRenderer.invoke('workspace:git-push'),
    gitPull: () => ipcRenderer.invoke('workspace:git-pull'),
    onGitSyncChanged: (callback) => subscribe('workspace:git-sync-changed', callback),

    // ── Canvas ───────────────────────────────────────────────
    readCanvas: (spaceId) => ipcRenderer.invoke('canvas:read', spaceId),
    canvasHasContent: (spaceId) => ipcRenderer.invoke('canvas:has-content', spaceId),
    writeCanvas: (...args) => ipcRenderer.invoke('canvas:write', ...args),
    closeCanvas: (...args) => ipcRenderer.invoke('canvas:close', ...args),
    canvasHistory: (spaceId) => ipcRenderer.invoke('canvas:history', spaceId),
    canvasRestore: (spaceId, sha) => ipcRenderer.invoke('canvas:restore', spaceId, sha),
    canvasPreviewVersion: (spaceId, sha) => ipcRenderer.invoke('canvas:preview-version', spaceId, sha),
    readActivityLog: (spaceId) => ipcRenderer.invoke('canvas:read-activity-log', spaceId),
    pasteFile: (spaceId, filename, dataArray) =>
      ipcRenderer.invoke('canvas:paste-file', spaceId, filename, dataArray),
    readFile: (spaceId, relativePath) =>
      ipcRenderer.invoke('canvas:read-file', spaceId, relativePath),
    openSpaceFolder: (spaceId) =>
      ipcRenderer.invoke('canvas:open-folder', spaceId),
    getCanvasAgentState: (spaceId) =>
      ipcRenderer.invoke('canvas:get-agent-state', spaceId),

    // ── Canvas export / sharing ──────────────────────────────
    exportCanvas: (spaceId, format) => ipcRenderer.invoke('canvas:export', spaceId, format),
    shareCanvas: (spaceId, format) => ipcRenderer.invoke('canvas:share', spaceId, format),
    exportCanvasToDestination: (spaceId, destinationId, format) =>
      ipcRenderer.invoke('canvas:export-to-destination', spaceId, destinationId, format),
    listCanvasArtifacts: (spaceId) => ipcRenderer.invoke('canvas-artifact:list', spaceId),
    listAllCanvasArtifacts: (spaceIds) => ipcRenderer.invoke('canvas-artifact:list-all', spaceIds),
    openCanvasArtifact: (spaceId, artifactId) =>
      ipcRenderer.invoke('canvas-artifact:open', spaceId, artifactId),
    listExportDestinations: () => ipcRenderer.invoke('export-destinations:list'),
    saveExportDestinations: (destinations) =>
      ipcRenderer.invoke('export-destinations:save', destinations),
    selectFolder: (options) => ipcRenderer.invoke('dialog:select-folder', options),

    // ── Agent ────────────────────────────────────────────────
    launchAgent: (spaceId, selectedText, anchor, options?) =>
      ipcRenderer.invoke('agent:launch', spaceId, selectedText, anchor, options),
    launchDocumentAgent: (spaceId, options?) =>
      ipcRenderer.invoke('agent:launch-document', spaceId, options),
    launchCommentAgent: (spaceId, commentBody, quotedText, anchor, personaHandle, threadId) =>
      ipcRenderer.invoke('agent:launch-from-comment', spaceId, commentBody, quotedText, anchor, personaHandle, threadId),
    listAgents: (spaceId) =>
      ipcRenderer.invoke('agent:list', spaceId),
    approveAgent: (agentId, requestId, approved) =>
      ipcRenderer.invoke('agent:approve', agentId, requestId, approved),
    respondToUserInput: (agentId, requestId, answer, wasFreeform) =>
      ipcRenderer.invoke('agent:respond-user-input', agentId, requestId, answer, wasFreeform),
    respondToElicitation: (agentId, requestId, action, content?) =>
      ipcRenderer.invoke('agent:respond-elicitation', agentId, requestId, action, content),
    resolveSandboxBlock: (agentId, requestId, decision) =>
      ipcRenderer.invoke('agent:resolve-sandbox', agentId, requestId, decision),
    disableSandbox: (agentId) =>
      ipcRenderer.invoke('agent:disable-sandbox', agentId),
    abortAgent: (agentId) =>
      ipcRenderer.invoke('agent:abort', agentId),
    openAgentCli: (agentId) =>
      ipcRenderer.invoke('agent:open-cli', agentId),
    quickLaunchAgent: (prompt, personaHandle) =>
      ipcRenderer.invoke('agent:quick-launch', prompt, personaHandle),
    listAgentPage: (request) => ipcRenderer.invoke('agent:list-page', request),
    getPendingInteractions: () => ipcRenderer.invoke('agent:pending-interactions'),
    getAgent: (agentId) => ipcRenderer.invoke('agent:get', agentId),
    getAgentHistoryPage: (agentId, request) => ipcRenderer.invoke('agent:history-page', agentId, request),
    listAllAgents: () =>
      ipcRenderer.invoke('agent:list-all'),
    deleteAgentSession: (agentId) =>
      ipcRenderer.invoke('agent:delete-session', agentId),
    launchCloudAgent: (spaceId, prompt) =>
      ipcRenderer.invoke('agent:launch-cloud', spaceId, prompt),
    getCloudJobStatus: (agentId) =>
      ipcRenderer.invoke('agent:cloud-status', agentId),
    getAgentHistory: (agentId) =>
      ipcRenderer.invoke('agent:get-history', agentId),
    getAgentWorkingDir: (agentId) =>
      ipcRenderer.invoke('agent:get-working-dir', agentId),
    setAgentYolo: (agentId, enabled) =>
      ipcRenderer.invoke('agent:set-yolo', agentId, enabled),
    enableRemote: (agentId) =>
      ipcRenderer.invoke('agent:enable-remote', agentId),
    disableRemote: (agentId) =>
      ipcRenderer.invoke('agent:disable-remote', agentId),
    getAgentRemoteState: (agentId) =>
      ipcRenderer.invoke('agent:get-remote-state', agentId),
    resetAgentRemote: (agentId) =>
      ipcRenderer.invoke('agent:reset-remote', agentId),

    // ── App-level remote ────────────────────────────────────
    setAppRemote: (enabled) =>
      ipcRenderer.invoke('app:set-remote', enabled),
    getAppRemoteStatus: () =>
      ipcRenderer.invoke('app:get-remote-status'),
    onAppRemoteChanged: (callback) => subscribe('app:remote-changed', callback),

    // ── CLI session ──────────────────────────────────────────
    launchCliSession: () =>
      ipcRenderer.invoke('cli:launch-session'),

    // ── Chat ─────────────────────────────────────────────────
    sendChatMessage: (agentId, prompt, attachments?) =>
      ipcRenderer.invoke('chat:send-message', agentId, prompt, attachments),
    setChatModel: (agentId, model) =>
      ipcRenderer.invoke('chat:set-model', agentId, model),
    onChatEvent: (agentId, callback) => subscribe(`chat:event:${agentId}`, callback),

    // ── Sub-agents ───────────────────────────────────────────
    subagentAPI: {
      list: (parentAgentId) =>
        ipcRenderer.invoke('subagent:list', parentAgentId),
      listPersisted: (parentAgentId) =>
        ipcRenderer.invoke('subagent:list-persisted', parentAgentId),
      read: (parentAgentId, agentId) =>
        ipcRenderer.invoke('subagent:read', parentAgentId, agentId),
      write: (parentAgentId, agentId, message) =>
        ipcRenderer.invoke('subagent:write', parentAgentId, agentId, message),
      cancel: (parentAgentId, agentId) =>
        ipcRenderer.invoke('subagent:cancel', parentAgentId, agentId),
      onChanged: (parentAgentId, callback) => subscribe(`subagent:changed:${parentAgentId}`, callback),
    },

    // ── Window (fire-and-forget) ─────────────────────────────
    hideWindow: () => ipcRenderer.send('window:hide'),
    keepWindowOpen: () => ipcRenderer.send('window:keep-open'),
    expandWindow: () => ipcRenderer.send('window:expand'),
    collapseWindow: () => ipcRenderer.send('window:collapse'),
    getPinned: () => ipcRenderer.invoke('window:get-pinned'),
    setPinned: (pinned) => ipcRenderer.send('window:set-pinned', pinned),
    onPinnedChanged: (callback) => subscribe('window:pinned-changed', callback),

    // ── Canvas popout window ─────────────────────────────────
    openCanvasWindow: (target) => ipcRenderer.send('canvas-window:open', target),
    openNewCanvasWindow: (target) => ipcRenderer.send('canvas-window:open-new', target),
    onLoadCanvasTarget: (callback) => subscribe('canvas-window:load-target', callback),
    onCanvasWindowClosed: (callback) => subscribe('canvas-window:closed', callback),
    updateCanvasWindowTitle: (title) => ipcRenderer.send('canvas-window:update-title', title),
    setCanvasAlwaysOnTop: (pinned) => ipcRenderer.send('canvas-window:set-always-on-top', pinned),
    getCanvasAlwaysOnTop: () => ipcRenderer.invoke('canvas-window:get-always-on-top'),
    notifyCanvasThemeChanged: (theme) => ipcRenderer.send('canvas-window:theme-changed', theme),
    onCanvasThemeChanged: (callback) => subscribe('canvas-window:theme-changed', callback),
    onFontChanged: (callback) => subscribe<[IpcEventPayload<'settings:font-changed'>]>('settings:font-changed', (payload) => callback(payload.font)),
    onCanvasRequestHide: (callback) => subscribe('canvas-window:request-hide', callback),
    canvasHideReady: () => ipcRenderer.send('canvas-window:hide-ready'),
    openAgentChatInPanel: (data) => ipcRenderer.send('main-window:open-agent-chat', data),
    onOpenAgentChatInPanel: (callback) => subscribe('main-window:open-agent-chat', callback),
    openPersonaSandboxEditor: (personaHandle) =>
      ipcRenderer.send('main-window:open-persona-sandbox-editor', { personaHandle }),
    onOpenPersonaSandboxEditor: (callback) => subscribe('main-window:open-persona-sandbox-editor', callback),

    // ── Canvas child pages ──────────────────────────────────
    createPage: (spaceId, pageName) => ipcRenderer.invoke('canvas:create-page', spaceId, pageName),
    readPage: (spaceId, pageName) => ipcRenderer.invoke('canvas:read-page', spaceId, pageName),
    writePage: (...args) => ipcRenderer.invoke('canvas:write-page', ...args),
    closePage: (...args) => ipcRenderer.invoke('canvas:close-page', ...args),
    listPages: (spaceId) => ipcRenderer.invoke('canvas:list-pages', spaceId),
    openPageWindow: (target) => ipcRenderer.send('canvas-window:open-page', target),
    openLink: (spaceId, url) => ipcRenderer.invoke('canvas:open-link', spaceId, url),
    resolveLink: (spaceId, url) => ipcRenderer.invoke('canvas:resolve-link', spaceId, url),

    // ── Settings popout window ──────────────────────────────
    openSettingsWindow: () => ipcRenderer.send('settings-window:open'),
    onSettingsRefresh: (callback) => subscribe('settings-window:refresh', callback),
    onHotkeysChanged: (callback) => subscribe('hotkeys:changed', callback),

    // ── Window / workspace events ────────────────────────────
    onWindowShown: (callback) => subscribe('window:shown', callback),
    onWindowToggle: (callback) => subscribe('window:toggle', callback),
    onRequestHide: (callback) => subscribe('window:request-hide', callback),
    onWorkspaceCommitted: (callback) => subscribe('workspace:committed', callback),
    onWorkspaceChanged: (callback) => subscribe('workspace:changed', callback),
    onSpaceTitleUpdated: (callback) => subscribe('space:title-updated', callback),
    onSpaceDeleted: (callback) => subscribe('space:deleted', callback),
    onSpaceIndexChanged: (callback) => subscribe('space:index-changed', callback),

    // ── Agent events ─────────────────────────────────────────
    onAgentStatusChanged: (callback) => subscribe('agent:status-changed', callback),
    onAgentApprovalNeeded: (callback) => subscribe('agent:approval-needed', callback),
    onAgentApprovalResolved: (callback) => subscribe('agent:approval-resolved', callback),
    onAgentUserInputRequested: (callback) => subscribe('agent:user-input-requested', callback),
    onAgentUserInputResolved: (callback) => subscribe('agent:user-input-resolved', callback),
    onAgentElicitationRequested: (callback) => subscribe('agent:elicitation-requested', callback),
    onAgentElicitationResolved: (callback) => subscribe('agent:elicitation-resolved', callback),
    onAgentSandboxBlocked: (callback) => subscribe('agent:sandbox-blocked', callback),
    onAgentSandboxResolved: (callback) => subscribe('agent:sandbox-resolved', callback),
    onAgentCompleted: (callback) => subscribe('agent:completed', callback),
    onAgentYoloChanged: (callback) => subscribe('agent:yolo-changed', callback),
    onAgentRemoteChanged: (callback) => subscribe('agent:remote-changed', callback),
    onNotificationApprovalClicked: (callback) => subscribe('notification:approval-clicked', callback),
    onAgentPresenceStarted: (callback) => subscribe('agent:presence-started', callback),
    onAgentPresenceEnded: (callback) => subscribe('agent:presence-ended', callback),
    onAgentReplyReady: (callback) => subscribe('agent:reply-ready', callback),
    onCanvasContentUpdated: (callback) => subscribe('canvas:content-updated', callback),
    onCanvasArtifactPublished: (callback) => subscribe('canvas-artifact:published', callback),

    // ── Space events ────────────────────────────────────────
    onSpaceProcessed: (callback) => subscribe('space:processed', callback),
    onRecurrenceResult: (callback) => subscribe('space:recurrence', callback),
    onRecurrenceApplied: (callback) => subscribe('space:recurrence-applied', callback),
    onRecallHint: (callback) => subscribe('space:recall', callback),

    // ── Skills ──────────────────────────────────────────────
    listSkills: () => ipcRenderer.invoke('skill:list'),
    readSkill: (skillId) => ipcRenderer.invoke('skill:read', skillId),
    writeSkill: (skillId, frontmatter, body) => ipcRenderer.invoke('skill:write', skillId, frontmatter, body),
    createSkill: (name) => ipcRenderer.invoke('skill:create', name),
    createSkillFromPrompt: (description) => ipcRenderer.invoke('skill:create-from-prompt', description),
    deleteSkill: (skillId) => ipcRenderer.invoke('skill:delete', skillId),
    openSkillFolder: (skillId) => ipcRenderer.invoke('skill:open-folder', skillId),
    createSpaceFromSkill: (skillId) => ipcRenderer.invoke('skill:create-space', skillId),
    launchSkill: (skillId) => ipcRenderer.invoke('skill:launch', skillId),
    invokeSkill: (input) => ipcRenderer.invoke('skill:invoke', input),
    setSkillSchedule: (skillId, frequency, time, day, options) => ipcRenderer.invoke('skill:set-schedule', skillId, frequency, time, day, options),
    listSkillScheduleSources: () => ipcRenderer.invoke('skill:schedule-sources'),
    clearSkillSchedule: (skillId) => ipcRenderer.invoke('skill:clear-schedule', skillId),
    setSkillCanvas: (skillId, canvas, spaceMode) => ipcRenderer.invoke('skill:set-canvas', skillId, canvas, spaceMode),
    onSkillsChanged: (callback) => subscribe('skills:changed', callback),

    // ── Updates ──────────────────────────────────────────────
    onUpdateStateChanged: (callback) => subscribe('update:state-changed', callback),
    installUpdate: () => ipcRenderer.invoke('update:install'),
    checkForUpdate: () => ipcRenderer.invoke('update:check'),
    downloadUpdate: () => ipcRenderer.invoke('update:download'),
    getUpdateState: () => ipcRenderer.invoke('update:get-state'),
    openUpdateLog: () => ipcRenderer.invoke('update:open-log'),

    // ── Platform ─────────────────────────────────────────────
    getPlatform: () => transport.platform,
  };


  return api;
}
