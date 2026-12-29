/**
 * The only place the lists are read from main, and where main's events reach
 * the stores.
 */
import { getReadAPI, type WhimAPI } from '../ipc-client';
import type { AgentListAllItem } from '../../shared/ipc-contract';
import type { Page } from '../../shared/paging';
import { refreshFocus } from '../focus-mode';
import { spaceStore } from './space-store';
import { agentStore, type AgentPrompt } from './agent-store';
import { skillStore } from './skill-store';
import { historyStore } from './history-store';
import { personaStore } from './persona-store';
import { canvasArtifactStore } from './canvas-artifact-store';
import { RefreshCoordinator } from './refresh-coordinator';
import type { RefreshTiming } from './refresh-coordinator';

const REFRESH_DELAY_MS = 300;
type Collection = 'spaces' | 'agents' | 'prompts' | 'skills' | 'history' | 'personas' | 'artifacts';
type PagedList = 'spaces' | 'agents' | 'history';
interface BridgeOptions {
  isListVisible?: () => boolean;
}
interface SnapshotOptions {
  /** An explicit editor/settings action may need data without a visible list. */
  force?: boolean;
  /** Use after a mutation, not for concurrent readers of the same snapshot. */
  invalidate?: boolean;
  /** Show the page this leads to; undefined is the first one. */
  cursor?: string;
}
interface BridgeState {
  api: WhimAPI;
  visible: () => boolean;
  timer: ReturnType<typeof setTimeout> | null;
  pending: Set<Collection>;
  workspace: boolean;
  wasVisible: boolean;
}
let state: BridgeState | null = null;
let coordinators = new WeakMap<WhimAPI, RefreshCoordinator>();
let workspaceGeneration = 0;
let artifactFullRevision = 0;
const artifactRevisions = new Map<string, number>();

/** For each list, the search it shows and the cursors that led to its page. */
const trails = new Map<PagedList, { query: string; cursors: string[] }>();
/** A page asked for but not shown yet. Any read of the list may be the one to fetch it. */
const wanted = new Map<PagedList, { query: string; cursor?: string }>();

/** Show every list from its first page again. */
export function returnToFirstPages(): void {
  trails.clear();
  wanted.clear();
}

/** Read the page a list is on, or the one that was asked for. */
async function readPage<P extends Page<unknown>>(
  list: PagedList, query: string, read: (cursor?: string) => Promise<P>,
): Promise<{ page: P & { trail: string[] }; remember: () => void }> {
  const shown = trails.get(list);
  const next = wanted.get(list);
  let trail = shown?.query === query ? shown.cursors : [];
  if (next?.query === query) {
    const { cursor } = next;
    const seen = cursor === undefined ? -1 : trail.indexOf(cursor);
    trail = cursor !== undefined && seen < 0 ? [...trail, cursor] : trail.slice(0, seen + 1);
  }
  try {
    let page = await read(trail[trail.length - 1]);
    // Everything on a later page can be gone by now. Go back to one with rows.
    while (page.items.length === 0 && trail.length > 0) {
      trail = trail.slice(0, -1);
      page = await read(trail[trail.length - 1]);
    }
    return {
      page: { ...page, trail },
      remember: () => {
        trails.set(list, { query, cursors: trail });
        if (wanted.get(list) === next) wanted.delete(list);
      },
    };
  } catch (error) {
    if (wanted.get(list) === next) wanted.delete(list);
    throw error;
  }
}

export function getWorkspaceGeneration(): number {
  return workspaceGeneration;
}

/** In-memory IPC round-trip timings, with no IDs, paths, payloads or errors. */
export function getRefreshTimings(api: WhimAPI): RefreshTiming[] {
  return coordinator(api).getTimings();
}

function coordinator(api: WhimAPI): RefreshCoordinator {
  api = getReadAPI(api);
  let value = coordinators.get(api);
  if (!value) {
    value = new RefreshCoordinator(() => !state || state.api !== api || (state.workspace && state.visible()));
    coordinators.set(api, value);
  }
  return value;
}

function invalidate(api: WhimAPI, collections: Collection[]): void {
  for (const key of collections) coordinator(api).invalidate(key);
}

function consumePending(api: WhimAPI, ...collections: Collection[]): void {
  if (state?.api !== api) return;
  for (const key of collections) state.pending.delete(key);
}

function schedule(...collections: Collection[]): void {
  if (!state) return;
  invalidate(state.api, collections);
  for (const key of collections) state.pending.add(key);
  // Fixed window, not a sliding debounce: a continuous stream cannot starve it.
  if (state.timer || !state.visible() || !state.workspace) return;
  state.timer = setTimeout(() => {
    if (!state) return;
    state.timer = null;
    void flushPending();
  }, REFRESH_DELAY_MS);
}

async function flushPending(): Promise<void> {
  if (!state || !state.visible() || !state.workspace) return;
  const { api, pending } = state;
  state.pending = new Set();
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  const loads: Promise<void>[] = [];
  if (pending.has('spaces')) loads.push(loadSpacesSnapshot(api));
  else if (pending.has('agents')) loads.push(loadAgentsSnapshot(api));
  if (pending.has('prompts')) loads.push(loadPromptsSnapshot(api));
  if (pending.has('skills')) loads.push(loadSkillsSnapshot(api));
  if (pending.has('history')) loads.push(loadHistorySnapshot(api));
  if (pending.has('personas')) loads.push(loadPersonasSnapshot(api));
  if (pending.has('artifacts') && !pending.has('spaces')) loads.push(loadCanvasArtifactsSnapshot(api));
  loads.push(coordinator(api).flush());
  // Explicit editor reads can join these flights and reject on failure. Each
  // resource reports its failure, and siblings still hydrate independently.
  await Promise.allSettled(loads);
}

/** Both native show and browser visibility use this path and share flights. */
export function refreshVisibleCollections(): Promise<void> {
  if (!state) return Promise.resolve();
  if (!state.visible() || !state.workspace) {
    state.wasVisible = false;
    return Promise.resolve();
  }
  if (!state.wasVisible) {
    state.wasVisible = true;
    for (const key of ['spaces', 'prompts', 'artifacts'] as const) state.pending.add(key);
    if (spaceStore.getState().filter === 'skills') state.pending.add('skills');
    if (spaceStore.getState().filter === 'closed') state.pending.add('history');
  }
  return flushPending();
}

export function installIpcBridge(api: WhimAPI, options: BridgeOptions = {}): void {
  if (state) return;
  api = getReadAPI(api);
  state = {
    api, visible: options.isListVisible ?? (() => true), timer: null,
    pending: new Set(), workspace: true, wasVisible: false,
  };
  api.onSpaceIndexChanged?.(data => {
    if (data.error) console.error('[search]', data.error);
    else schedule('spaces', 'history');
  });
  api.onSpaceDeleted?.(() => schedule('spaces', 'history'));

  const waiting = (prompt: AgentPrompt): void => {
    agentStore.addPrompt(prompt);
    schedule('agents', 'prompts');
  };
  const answered = ({ agentId, requestId }: { agentId: string; requestId: string }): void => {
    agentStore.removePrompt(agentId, requestId);
    schedule('agents', 'prompts');
  };
  api.onAgentApprovalNeeded(request => waiting({ kind: 'approval', request }));
  api.onAgentApprovalResolved(answered);
  api.onAgentUserInputRequested(request => waiting({ kind: 'question', request }));
  api.onAgentUserInputResolved(answered);
  api.onAgentElicitationRequested(request => waiting({ kind: 'form', request }));
  api.onAgentElicitationResolved(answered);
  api.onAgentSandboxBlocked(request => waiting({ kind: 'blocked', request }));
  api.onAgentSandboxResolved(answered);
  api.onAgentYoloChanged(data => {
    agentStore.updateAgent(data.agentId, { yoloMode: data.enabled });
    schedule('agents');
  });
  api.onAgentRemoteChanged(data => {
    agentStore.setRemoteState(data.agentId, { enabled: data.enabled, url: data.url });
  });
  api.onAgentStatusChanged(data => {
    if (isAgentStatus(data.status)) {
      if (data.status === 'completed' || data.status === 'failed') agentStore.clearPrompts(data.agentId);
      agentStore.updateAgent(data.agentId, {
        status: data.status,
        ...(data.summary === undefined ? {} : { summary: data.summary }),
      });
    }
    schedule('spaces', 'agents', 'history');
  });
  api.onAgentCompleted(data => {
    // The completion payload does not distinguish success from failure.
    if (data.summary !== undefined) agentStore.updateAgent(data.agentId, { summary: data.summary });
    schedule('spaces', 'agents', 'history');
  });
  api.onSpaceProcessed(() => schedule('spaces', 'agents', 'history'));
  api.onSpaceTitleUpdated(data => {
    spaceStore.updateSpaceTitle(data.spaceId, data.title);
    schedule('spaces', 'history');
  });
  api.onRecurrenceApplied(() => schedule('spaces', 'history'));
  api.onSkillsChanged(() => schedule('skills'));
  api.onCanvasArtifactPublished(data => {
    // Invalidate a full read too: it must not overwrite a newer keyed update.
    invalidate(api, ['artifacts']);
    coordinator(api).invalidate(`artifact:${data.spaceId}`);
    void loadSpaceArtifacts(api, data.spaceId);
  });
  api.onWorkspaceChanged(path => {
    workspaceGeneration += 1;
    artifactFullRevision += 1;
    artifactRevisions.clear();
    coordinator(api).reset();
    returnToFirstPages();
    if (state?.timer) clearTimeout(state.timer);
    if (state) {
      state.timer = null;
      state.pending.clear();
      state.workspace = !!path;
      state.wasVisible = false;
    }
    // Clear on A -> B as well as on disconnect; neither old rows nor late
    // snapshots may appear under the new workspace's actions.
    spaceStore.reset();
    agentStore.reset();
    skillStore.reset();
    historyStore.reset();
    personaStore.reset();
    canvasArtifactStore.clear();
    if (path) {
      schedule('spaces', 'prompts', 'skills', 'personas', 'artifacts', 'history');
      void flushPending();
    }
  });
}

/** Note which page a reader asked for. False when it only wants the current one fresh. */
function wantPage(api: WhimAPI, list: PagedList, query: string, options: SnapshotOptions): boolean {
  if (!('cursor' in options)) return false;
  wanted.set(list, { query, cursor: options.cursor });
  // A read already under way would answer with the page the user is leaving.
  invalidate(api, [list]);
  return true;
}

function isAgentStatus(status: string): status is AgentListAllItem['status'] {
  return status === 'running' || status === 'waiting-approval' || status === 'completed' || status === 'failed';
}

export function loadSpacesSnapshot(api: WhimAPI, options: SnapshotOptions = {}): Promise<void> {
  api = getReadAPI(api);
  if (state?.api === api && state.visible() && state.workspace) state.wasVisible = true;
  consumePending(api, 'spaces', 'agents');
  if (options.invalidate) invalidate(api, ['spaces', 'agents']);
  const turning = wantPage(api, 'spaces', spaceStore.getState().activeSearchQuery, options);
  const spaces = coordinator(api).request('spaces', async current => {
    const request = spaceStore.nextRequestId();
    const { activeSearchQuery: query } = spaceStore.getState();
    try {
      const { page, remember } = await readPage('spaces', query, cursor =>
        api.listSpacePage({ filter: query ? 'all' : 'open', query: query || undefined, cursor }));
      if (!current() || !spaceStore.isCurrentRequest(request)) return;
      remember();
      spaceStore.setPage(page, query);
    } catch (error) {
      if (current() && !turning) spaceStore.setFailed();
      throw error;
    }
    await Promise.all([
      loadCanvasArtifactsSnapshot(api),
      refreshFocus(api, current).catch(error => console.error('[focus] could not read the focused space', error)),
    ]);
  }, options.force || turning);
  if (turning) return spaces;
  return Promise.all([spaces, loadAgentsSnapshot(api, options)]).then(() => {});
}

export function loadAgentsSnapshot(api: WhimAPI, options: SnapshotOptions = {}): Promise<void> {
  api = getReadAPI(api);
  consumePending(api, 'agents');
  if (options.invalidate) invalidate(api, ['agents']);
  const turning = wantPage(api, 'agents', spaceStore.getState().activeSearchQuery, options);
  return coordinator(api).request('agents', async current => {
    const request = agentStore.nextRequestId();
    const { activeSearchQuery: query } = spaceStore.getState();
    try {
      const { page, remember } = await readPage('agents', query, cursor =>
        api.listAgentPage({ query: query || undefined, cursor }));
      if (!current() || !agentStore.isCurrentRequest(request)
        || query !== spaceStore.getState().activeSearchQuery) return;
      remember();
      agentStore.setPage(page);
    } catch (error) {
      if (current() && !turning) agentStore.setFailed();
      throw error;
    }
  }, options.force || turning);
}

/** Ask main which workers are waiting for the user, and for what. */
export function loadPromptsSnapshot(api: WhimAPI, options: SnapshotOptions = {}): Promise<void> {
  api = getReadAPI(api);
  consumePending(api, 'prompts');
  return coordinator(api).request('prompts', async current => {
    const pending = await api.getPendingInteractions();
    if (current()) agentStore.setPrompts(pending);
  }, options.force);
}

export function loadSkillsSnapshot(api: WhimAPI, options: SnapshotOptions = {}): Promise<void> {
  api = getReadAPI(api);
  consumePending(api, 'skills');
  if (options.invalidate) invalidate(api, ['skills']);
  return coordinator(api).request('skills', async current => {
    const result = await api.listSkills();
    if (current()) skillStore.setSkills(result);
  }, options.force);
}

export function loadPersonasSnapshot(api: WhimAPI, options: SnapshotOptions = {}): Promise<void> {
  api = getReadAPI(api);
  consumePending(api, 'personas');
  if (options.invalidate) invalidate(api, ['personas']);
  return coordinator(api).request('personas', async current => {
    const result = await api.listPersonas();
    if (current()) personaStore.setPersonas(result || []);
  }, options.force);
}

export function loadHistorySnapshot(api: WhimAPI, options: SnapshotOptions = {}): Promise<void> {
  api = getReadAPI(api);
  consumePending(api, 'history');
  if (options.invalidate) invalidate(api, ['history']);
  const turning = wantPage(api, 'history', '', options);
  return coordinator(api).request('history', async current => {
    const request = historyStore.nextRequestId();
    try {
      const { page, remember } = await readPage('history', '', cursor =>
        api.listActivityPage({ cursor }));
      if (!current() || !historyStore.isCurrentRequest(request)) return;
      remember();
      historyStore.setPage(page);
    } catch (error) {
      if (current() && !turning) historyStore.setFailed();
      throw error;
    }
  }, options.force || turning);
}

export function loadCanvasArtifactsSnapshot(api: WhimAPI): Promise<void> {
  api = getReadAPI(api);
  consumePending(api, 'artifacts');
  return coordinator(api).request('artifacts', async current => {
    artifactFullRevision += 1;
    const revisions = new Map(artifactRevisions);
    const { artifacts } = await api.listAllCanvasArtifacts(spaceStore.getState().spaces.map(space => space.id));
    if (!current()) return;
    const newerSpaces = new Set([...artifactRevisions.keys()]
      .filter(id => artifactRevisions.get(id) !== revisions.get(id)));
    const reconciled = artifacts.filter(artifact => !newerSpaces.has(artifact.spaceId));
    for (const id of newerSpaces) reconciled.push(...canvasArtifactStore.getSpaceArtifacts(id));
    canvasArtifactStore.setArtifacts(reconciled);
  });
}

export function loadSpaceArtifacts(api: WhimAPI, spaceId: string, force = false): Promise<void> {
  api = getReadAPI(api);
  return coordinator(api).request(`artifact:${spaceId}`, async current => {
    const fullRevision = artifactFullRevision;
    artifactRevisions.set(spaceId, (artifactRevisions.get(spaceId) ?? 0) + 1);
    const { artifacts } = await api.listCanvasArtifacts(spaceId);
    if (current() && fullRevision === artifactFullRevision) canvasArtifactStore.setSpaceArtifacts(spaceId, artifacts);
  }, force);
}

/** False if the report couldn't be opened, usually because it has been removed. */
export async function openCanvasArtifact(api: WhimAPI, spaceId: string, artifactId: string): Promise<boolean> {
  const generation = workspaceGeneration;
  try {
    const result = await api.openCanvasArtifact(spaceId, artifactId);
    if (!result || !('error' in result) || !result.error) return true;
  } catch {
    console.error('[refresh] artifact open failed');
  }
  if (generation === workspaceGeneration) await loadSpaceArtifacts(api, spaceId, true);
  return false;
}

export async function refreshSpaceActivity(api: WhimAPI): Promise<void> {
  await Promise.all([
    loadSpacesSnapshot(api, { invalidate: true }),
    loadHistorySnapshot(api, { invalidate: true }),
  ]);
}

export async function restoreSpace(api: WhimAPI, spaceId: string) {
  const result = await api.unarchive(spaceId);
  if (result) await refreshSpaceActivity(api);
  return result;
}

export function _resetIpcBridgeForTests(): void {
  if (state) {
    if (state.timer) clearTimeout(state.timer);
    coordinator(state.api).reset();
  }
  state = null;
  coordinators = new WeakMap();
  returnToFirstPages();
  workspaceGeneration += 1;
  artifactFullRevision += 1;
  artifactRevisions.clear();
}
