/**
 * Agents from launch to removal. Only the Copilot runtime and Electron are
 * stand-ins: the database, the files, the settings, the prompts and the SDK's
 * session class are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { CopilotSession, type PermissionRequest, type SessionEvent, type SessionOptionsBase } from '@microsoft/copilot-sdk';
import { DEFAULT_SANDBOX_POLICY, type AgentPersona } from '../shared/ipc-contract';
import { joinComments, splitComments } from '../shared/canvas-document';

const env = vi.hoisted(() => {
  const { mkdtempSync, mkdirSync } = require('fs') as typeof import('fs');
  const { join } = require('path') as typeof import('path');
  const root = mkdtempSync(join((require('os') as typeof import('os')).tmpdir(), 'whim-agents-'));
  mkdirSync(join(root, 'profile'));
  return {
    root,
    sent: [] as Array<[string, any]>,
    servers: {} as Record<string, unknown>,
    primary: null as unknown,
    ephemeral: null as unknown,
    started: [] as Array<() => void>,
    workspace: '',
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => `${env.root}/profile`, getAppPath: () => env.root, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [{ isFocused: () => true, webContents: { send: (channel: string, payload: unknown) => env.sent.push([channel, payload]) } }] },
  Notification: { isSupported: () => false },
  ipcMain: { on: vi.fn(), handle: vi.fn(), emit: vi.fn() },
  session: { fromPartition: () => ({ protocol: { handle: vi.fn() }, setPermissionRequestHandler: vi.fn() }) },
}));
vi.mock('./ai', () => ({
  getCopilotClient: () => env.primary,
  ensureEphemeralCopilotClient: async () => env.ephemeral,
  onCopilotStarted: (listener: () => void) => env.started.push(listener),
}));
vi.mock('./notify', () => ({ notifyAllWindows: (channel: string, payload: unknown) => env.sent.push([channel, payload]) }));
vi.mock('./mcp', () => ({ getAllMcpServers: () => env.servers }));
vi.mock('./cloud-agent', () => ({
  getWorkspaceRepo: async () => ({ owner: 'octo', repo: 'app' }),
  getCloudJobStatus: async () => ({ status: 'completed', pullRequest: { url: 'https://github.com/octo/app/pull/7' } }),
}));
vi.mock('./cloud-agent-poller', async importOriginal => ({
  ...await importOriginal<typeof import('./cloud-agent-poller')>(),
  launchTrackedCloudAgent: vi.fn(async () => ({ agentId: 'job', sessionId: 'job-session', jobId: '1' })),
  stopCloudJobPoller: vi.fn(),
}));
vi.mock('./workspace', async importOriginal => ({
  ...await importOriginal<typeof import('./workspace')>(), scheduleAutoCommit: vi.fn(),
}));
vi.mock('./canvas/artifact-window', () => ({
  openArtifactWindow: vi.fn(), reloadArtifactWindow: vi.fn(), setArtifactWindowTitle: vi.fn(), findArtifactWindowByInstance: vi.fn(),
  onArtifactWindowClosed: vi.fn(),
}));
vi.mock('./storage', async () => {
  const runtimeHistory = new (await import('./runtime-history')).RuntimeHistory();
  const saved = await import('./database');
  return {
    ...await import('./workspace'), ...await import('./storage-documents'), ...await import('./services/skill-schedule-store'),
    ...await import('./canvas/artifact-store'), ...await import('./workspace-context'), ...saved,
    updateAgentSessionStatus: vi.fn(saved.updateAgentSessionStatus),
    getStorageGeneration: () => 0,
    getOpenWorkspace: () => env.workspace,
    openRuntimeHistory: vi.fn(runtimeHistory.open.bind(runtimeHistory)),
    appendRuntimeHistory: vi.fn(runtimeHistory.append.bind(runtimeHistory)),
    queryRuntimeHistory: runtimeHistory.page.bind(runtimeHistory),
    removeRuntimeHistory: vi.fn(runtimeHistory.remove.bind(runtimeHistory)),
  };
});

import {
  abortAgent, cancelSubagent, clearWorkspaceAgentState, deleteAgent, disableSandboxForSession, enableRemoteControl, getAgentDetail,
  getAgentHistoryPage, getAppRemoteStatus, getCanvasAgentState, launchCommentAgent, launchDocumentAgent, launchQuickAgent, listAgents,
  listAgentsPage, listPendingInteractions, messageSubagent, approveAgent, reconcileStaleAgents, resetRemoteControl, resolveSandboxBlock,
  getAgentWorkingDir, isAgentWorkingIn, sendChatMessage, setAgentModel, setAgentYolo, setAppRemote, stopWorkspaceAgents, subagentTracker,
} from './agent-service';
import { launchTrackedCloudAgent, startCloudJobPoller, stopCloudJobPoller } from './cloud-agent-poller';
import { loadConfig, setConfigValue } from './config';
import * as database from './database';
import { initSpaceCanvas, moveSpaceFolder, scheduleAutoCommit } from './workspace';
import { appendRuntimeHistory, removeRuntimeHistory, updateAgentSessionStatus } from './storage';
import { RESTART_INTERRUPTION_SUMMARY } from './services/scheduled-run-recovery';
import { workspaceContext } from './workspace-context';

// ── The runtime's stand-in ────────────────────────────────────

type Config = SessionOptionsBase & { cloud?: unknown; continuePendingWork?: boolean };
interface Opened {
  session: CopilotSession;
  config: Config;
  resumed: boolean;
  /** Every request whim sent for this session. */
  requests: Array<[method: string, params: any]>;
  /** What a method answers. An Error is thrown. */
  replies: Record<string, unknown>;
  /** Something happens in the session. */
  emit(type: SessionEvent['type'], data?: object, extra?: object): void;
  calls(method: string): any[];
}

class Runtime {
  opened: Opened[] = [];
  /** Set to make creating, loading or connecting fail, or wait. */
  create: () => unknown = () => undefined;
  resume: () => unknown = () => undefined;
  connect = vi.fn(async (_params: { sessionId: string }): Promise<void> => {});
  /** What a loaded session has in its history. */
  events: SessionEvent[] = [];
  sandbox: { supported: boolean; reason?: string } = { supported: true };
  replies: Record<string, unknown> = {};

  get last(): Opened { return this.opened[this.opened.length - 1]; }

  readonly client = {
    createSession: async (config: Config) => {
      await this.create();
      return this.open(`session-${++count}`, config, false);
    },
    resumeSession: async (id: string, config: Config) => {
      await this.resume();
      return this.open(id, config, true);
    },
    deleteSession: vi.fn(async (_id: string): Promise<void> => {}),
    rpc: {
      sandbox: { getHostSupport: async () => ({ capabilities: [], ...this.sandbox }) },
      sessions: { connect: this.connect },
      models: { list: async () => ({ models: [{ id: 'gpt-5' }, { id: 'opus' }] }) },
    },
  };

  private open(id: string, config: Config, resumed: boolean): CopilotSession {
    const requests: Opened['requests'] = [];
    const replies: Record<string, unknown> = {
      'session.send': { messageId: `message-${id}` },
      'session.detach': { success: true },
      'session.getMessages': { events: this.events },
      'session.model.getCurrent': { modelId: config.model ?? 'runtime-default' },
      'session.options.update': { success: true },
      'session.metadata.activity': { abortable: true, hasActiveWork: true },
      'session.remote.enable': { url: `https://github.com/${id}`, remoteSteerable: true, started: true },
      'session.eventLog.read': { events: this.events, cursor: 'end', hasMore: false },
      ...this.replies,
    };
    // The SDK leaves its constructor and dispatcher out of its public types.
    const session = Reflect.construct(CopilotSession, [id, {
      sendRequest: async (method: string, params: unknown) => {
        requests.push([method, params]);
        const reply = typeof replies[method] === 'function' ? await (replies[method] as (params: unknown) => unknown)(params) : replies[method];
        if (reply instanceof Error) throw reply;
        return reply ?? {};
      },
    }]) as CopilotSession & { _dispatchEvent(event: SessionEvent): void };
    if (config.events?.onEvent) session.on(config.events.onEvent);
    this.opened.push({
      session, config, resumed, requests, replies,
      emit: (type, data = {}, extra = {}) => session._dispatchEvent({
        id: `event-${++count}`, type, timestamp: new Date(1_800_000_000_000 + count).toISOString(), parentId: null, data, ...extra,
      } as unknown as SessionEvent),
      calls: method => requests.filter(([name]) => name === method).map(([, params]) => params),
    });
    return session;
  }
}

let count = 0;
let runtime: Runtime;
let ephemeral: Runtime;
let workspace: string;

const persona = (handle: string, extra: Partial<AgentPersona> = {}): AgentPersona => (
  { id: handle, handle, instructions: `You are ${handle}.`, model: '', runLocation: 'local', ...extra });
const dev = persona('dev');
const boxed = persona('boxed', {
  sandboxed: true, sandboxPolicyOverride: { ...DEFAULT_SANDBOX_POLICY, extraDeniedPaths: ['/private/secret'], allowWebFetch: false, allowMcpServers: true },
});
const cloudy = persona('cloudy', { runLocation: 'cloud', yolo: true });
const ghost = persona('ghost', { ephemeral: true });
const pr = persona('pr', { runLocation: 'cca' });

beforeEach(() => {
  env.workspace = workspace = fs.mkdtempSync(path.join(env.root, 'ws-'));
  fs.rmSync(path.join(env.root, 'profile', 'config.json'), { force: true });
  loadConfig();
  setConfigValue('workspace', workspace);
  setConfigValue('personas', [dev, boxed, cloudy, ghost, pr]);
  database.initDatabase(path.join(workspace, 'whim.db'), path.join(workspace, 'events'));
  env.primary = (runtime = new Runtime()).client;
  env.ephemeral = (ephemeral = new Runtime()).client;
  env.servers = {};
  env.sent.length = 0;
  vi.clearAllMocks();
});
afterEach(async () => {
  await flush();
  clearWorkspaceAgentState();
  database.closeDatabase();
});

/** Let events, saves and queued turns run their course. */
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => { setImmediate(resolve); }); };
const sent = (channel: string): any[] => env.sent.filter(([name]) => name === channel).map(([, payload]) => payload);
const chat = (agentId: string): any[] => sent(`chat:event:${agentId}`);
const row = (agentId: string) => database.getAgentSession(agentId);

/** A result that must not be an error. */
function ok<T extends object>(result: T): Exclude<T, { error: string }> {
  expect(result).not.toHaveProperty('error');
  return result as Exclude<T, { error: string }>;
}
async function launch(agent?: AgentPersona, options?: Parameters<typeof launchQuickAgent>[3]) {
  const { agentId } = ok(await launchQuickAgent('Do the thing', workspace, agent, options));
  return agentId;
}
/** Launch at GitHub, where the machine first has to come up. */
async function launchInCloud(): Promise<string> {
  const launched = launchQuickAgent('Do the thing', workspace, cloudy);
  await flush();
  runtime.last.emit('session.start', { sessionId: 'x' });
  return ok(await launched).agentId;
}
/** The agent says something and is done. */
async function finish(opened = runtime.last, content = 'All done.') {
  opened.emit('assistant.message', { messageId: `m-${++count}`, content });
  opened.emit('session.idle');
  await flush();
}
/** Everything in memory goes, as when whim closes and opens again. */
async function restart() {
  await stopWorkspaceAgents();
  await flush();
  clearWorkspaceAgentState();
  env.sent.length = 0;
}
function space(title: string, body = `# ${title}\n`) {
  const { id } = database.createSpace({ body });
  const folder = initSpaceCanvas(workspace, id, title, body);
  database.assignSpaceFolder(id, folder);
  const canvas = path.join(workspace, folder, 'canvas.md');
  return { id, folder, canvas, read: () => fs.readFileSync(canvas, 'utf-8') };
}
const shell = (fullCommandText: string, extra: object = {}) => ({
  kind: 'shell', toolCallId: `call-${++count}`, fullCommandText, intention: 'Run it', commands: [], possiblePaths: [], possibleUrls: [], ...extra,
} as unknown as PermissionRequest);
const ask = (opened: Opened, request: PermissionRequest) => (
  opened.config.permissions!.onRequest!(request, { sessionId: opened.session.sessionId, managedSettingsEnabled: false }));

// ── Launching ─────────────────────────────────────────────────

describe('launching a worker', () => {
  it('starts with what was chosen for it, and saves it', async () => {
    const folder = path.join(workspace, 'elsewhere');
    const file = path.join(workspace, 'notes.txt');
    fs.mkdirSync(folder);
    fs.writeFileSync(file, 'notes');
    const agentId = await launch(dev, { model: 'opus', yolo: true, workingDirectory: folder, attachments: [{ path: file }] });

    const { config, calls } = runtime.last;
    expect(config).toMatchObject({ workingDirectory: folder, model: 'opus' });
    expect(config.systemMessage).toMatchObject({ mode: 'append', content: expect.stringContaining('You are dev.') });
    expect(calls('session.send')).toMatchObject([{ prompt: 'Do the thing', attachments: [{ type: 'file', path: file, displayName: 'notes.txt' }] }]);
    expect(row(agentId)).toMatchObject({ status: 'running', persona_handle: 'dev', model: 'opus', yolo_mode: true, working_dir: folder, run_location: 'local' });

    await finish();
    expect(row(agentId)).toMatchObject({ status: 'completed', summary: 'Completed' });
    expect(sent('agent:completed')).toEqual([{ agentId, summary: 'Completed' }]);
  });

  it('refuses a folder or file that is not there, before anything starts', async () => {
    const missing = path.join(workspace, 'missing');
    expect(await launchQuickAgent('x', workspace, dev, { workingDirectory: missing })).toEqual({ error: expect.stringContaining('could not find the folder') });
    expect(await launchQuickAgent('x', workspace, dev, { attachments: [{ path: missing }] })).toEqual({ error: expect.stringContaining('could not find missing') });
    expect(runtime.opened).toEqual([]);
    expect(database.listAgentSessions()).toEqual([]);
  });

  it('uses the model from Settings unless the agent names one or it is no longer offered, and remembers what it runs on', async () => {
    setConfigValue('model', 'gpt-5');
    const chosen = await launch(dev);
    expect(runtime.last.config.model).toBe('gpt-5');
    await launch(persona('own', { model: 'opus' }));
    expect(runtime.last.config.model).toBe('opus');
    setConfigValue('model', 'retired');
    const fallback = await launch(dev);
    expect(runtime.last.config.model).toBeUndefined();
    await flush();
    expect([row(chosen)?.model, row(fallback)?.model]).toEqual(['gpt-5', 'runtime-default']);
    expect(await getAgentDetail(fallback)).toMatchObject({ model: 'runtime-default' });
  });

  it('leaves a failed worker when its first message is refused, and a new message brings it back', async () => {
    runtime.replies['session.send'] = new Error('Prompt rejected');
    expect(await launchQuickAgent('Do the thing', workspace, dev)).toEqual({ error: 'Prompt rejected' });
    const [{ id }] = database.listAgentSessions();
    expect(row(id)).toMatchObject({ status: 'failed', summary: 'Error: Prompt rejected' });
    expect(runtime.last.requests.map(([method]) => method)).toEqual(expect.arrayContaining(['session.abort', 'session.detach']));

    runtime.replies = {};
    ok(await sendChatMessage(id, 'Try again'));
    expect(runtime.last).toMatchObject({ resumed: true });
    expect(row(id)?.status).toBe('running');
  });

  it('sends the first message to a cloud agent once its machine is up, on the repository of the workspace', async () => {
    const launched = launchQuickAgent('Do the thing', workspace, cloudy);
    await flush();
    const { config, calls, emit } = runtime.last;
    expect(config.cloud).toEqual({ repository: { owner: 'octo', name: 'app' } });
    expect(calls('session.send')).toEqual([]);
    emit('session.start', { sessionId: 'x' });
    const { agentId } = ok(await launched);
    expect(calls('session.send')).toHaveLength(1);
    expect(row(agentId)).toMatchObject({ run_location: 'cloud', status: 'running' });
  });

  it('never starts a sandboxed agent on a computer that cannot provide a sandbox', async () => {
    runtime.sandbox = { supported: false, reason: 'Install bubblewrap.' };
    expect(await launchQuickAgent('Do the thing', workspace, boxed)).toEqual({ error: expect.stringMatching(/@boxed runs in a sandbox.*Install bubblewrap\./) });
    expect(runtime.opened).toEqual([]);
    ok(await launchQuickAgent('Do the thing', workspace, dev));
  });

  it('shows what a canvas run changed, and keeps it as a version', async () => {
    const { id, folder, canvas, read } = space('Plan');
    ok(await launchDocumentAgent(id, workspace, folder));
    await finish();
    expect(sent('canvas:content-updated')).toEqual([]);
    expect(scheduleAutoCommit).not.toHaveBeenCalled();

    ok(await launchDocumentAgent(id, workspace, folder));
    fs.writeFileSync(canvas, '# Better plan\n');
    await finish();
    expect(sent('canvas:content-updated')).toEqual([{ spaceId: id, content: read() }]);
    expect(sent('space:title-updated')).toEqual([{ spaceId: id, title: 'Better plan' }]);
    expect(scheduleAutoCommit).toHaveBeenCalledWith(workspace);
  });

  it('hands a canvas run with the Copilot cloud agent the instructions, the request and the document', async () => {
    const { id, folder, canvas } = space('Fix login', joinComments('# Fix login\n\nIt loops.', [{ id: 't', quote: 'loops', comments: [], anchor: {} }]));
    expect(canvas).toBeTruthy();
    ok(await launchDocumentAgent(id, workspace, folder, { personaHandle: 'pr', promptOverride: 'Open a pull request' }));
    const [{ prompt, spaceId, personaHandle }] = vi.mocked(launchTrackedCloudAgent).mock.lastCall!;
    expect({ spaceId, personaHandle }).toEqual({ spaceId: id, personaHandle: 'pr' });
    for (const part of ['You are pr.', 'Open a pull request', path.join(folder, 'canvas.md'), 'It loops.']) expect(prompt).toContain(part);
    expect(prompt).not.toContain('whim-comments');
    expect(runtime.opened).toEqual([]);
  });
});

// ── Follow-up messages ────────────────────────────────────────

describe('a follow-up message', () => {
  it('goes to the same session, also after an error', async () => {
    const agentId = await launch(dev);
    runtime.last.emit('session.error', { errorType: 'rate_limit', message: 'Too many requests' });
    await flush();
    expect(row(agentId)).toMatchObject({ status: 'failed', summary: 'Error: Too many requests' });
    expect(ok(await sendChatMessage(agentId, 'Go on'))).toEqual({ messageId: expect.any(String) });
    expect(runtime.opened).toHaveLength(1);
    expect(runtime.last.calls('session.send').map(({ prompt }) => prompt)).toEqual(['Do the thing', 'Go on']);
    expect(row(agentId)?.status).toBe('running');
  });

  it('leaves everything as it was when it cannot be sent', async () => {
    const agentId = await launch(dev);
    await finish();
    runtime.last.replies['session.send'] = new Error('Connection lost');
    expect(await sendChatMessage(agentId, 'Go on')).toEqual({ error: 'Connection lost' });
    expect(row(agentId)).toMatchObject({ status: 'completed', summary: 'Completed' });
    expect(await sendChatMessage(agentId, 'Look', [{ path: path.join(workspace, 'gone.txt') }])).toEqual({ error: expect.stringContaining('could not find gone.txt') });
    expect(row(agentId)?.status).toBe('completed');
  });

  it('waits its turn while the previous one is still being saved, and retries that first when it failed', async () => {
    const agentId = await launch(dev);
    const save = vi.mocked(updateAgentSessionStatus);
    save.mockImplementationOnce(() => { throw new Error('disk is full'); });
    runtime.last.emit('session.idle');
    await flush();
    expect(sent('agent:completed')).toEqual([]);
    save.mockImplementationOnce(() => { throw new Error('disk is still full'); });
    expect(await sendChatMessage(agentId, 'Too early')).toEqual({ error: expect.stringContaining("your message wasn't sent") });
    ok(await sendChatMessage(agentId, 'Now'));
    expect(sent('agent:completed')).toHaveLength(1);
    expect(runtime.last.calls('session.send').map(({ prompt }) => prompt)).toEqual(['Do the thing', 'Now']);
  });

  it.each(['stopped', 'restarted'] as const)('brings a %s worker back with its sandbox, instructions, tools and model', async how => {
    env.servers = { files: { type: 'local', command: 'files', args: [] } };
    const agentId = await launch(boxed, { model: 'opus' });
    if (how === 'stopped') await abortAgent(agentId);
    else await restart();
    expect(row(agentId)?.status).toBe('failed');

    ok(await sendChatMessage(agentId, 'Go on'));
    const { config, resumed, calls } = runtime.last;
    expect(resumed).toBe(true);
    expect(config).toMatchObject({
      model: 'opus', workingDirectory: workspace,
      permissions: { sandbox: { enabled: true, allowBypass: true, userPolicy: { filesystem: { deniedPaths: ['/private/secret'] } } } },
      tools: { excludedTools: ['builtin:web_fetch'] },
      events: { streaming: true },
    });
    expect(Object.keys(config.mcp?.servers ?? {})).toEqual(['files']);
    expect((config.systemMessage as { content: string }).content).toMatch(/You are boxed\.[\s\S]*SANDBOX MODE/);
    expect(config.tools?.definitions?.map(tool => tool.name)).toEqual(['ask_user']);
    expect(calls('session.send')).toHaveLength(1);
    expect(row(agentId)?.status).toBe('running');
  });

  it('does not bring back a worker whose agent is gone, because nobody knows its limits any more', async () => {
    const agentId = await launch(boxed);
    await restart();
    setConfigValue('personas', [dev]);
    expect(await sendChatMessage(agentId, 'Go on')).toEqual({ error: expect.stringMatching(/ran as @boxed.*no longer exists/) });
    expect(runtime.opened).toHaveLength(1);
  });

  it('continues in a new session that knows the conversation when the old one is gone', async () => {
    const agentId = await launch(boxed);
    runtime.last.emit('user.message', { messageId: 'u', content: 'Do the thing' });
    runtime.last.emit('assistant.message', { messageId: 's', content: 'sub-agent chatter' }, { agentId: 'sub' });
    await finish(runtime.last, 'I found three problems.');
    await restart();
    runtime.resume = () => { throw new Error('Session not found'); };

    expect(ok(await sendChatMessage(agentId, 'Fix them'))).toMatchObject({ restarted: true });
    const { config, session } = runtime.last;
    const { content } = config.systemMessage as { content: string };
    expect(content).toMatch(/You are boxed\.[\s\S]*\*\*User:\*\* Do the thing[\s\S]*\*\*Assistant:\*\* I found three problems\./);
    expect(content).not.toContain('chatter');
    expect(config.permissions?.sandbox).toMatchObject({ enabled: true });
    expect(row(agentId)).toMatchObject({ session_id: session.sessionId, status: 'running' });
    expect(chat(agentId)).toContainEqual(expect.objectContaining({ type: 'session.restarted' }));
  });

  it('follows its space into the archive and back', async () => {
    const target = space('Notes');
    const { agentId } = ok(await launchDocumentAgent(target.id, workspace, target.folder));
    await finish();
    moveSpaceFolder(workspace, target.folder, true);
    const archived = path.join(workspace, '.whim', 'archive', target.folder);
    expect(await getAgentWorkingDir(agentId)).toBe(archived);
    // From the desktop and from a phone at the same time.
    for (const result of await Promise.all([sendChatMessage(agentId, 'Go on'), sendChatMessage(agentId, 'Go on')])) ok(result);
    expect(runtime.opened.map(({ config }) => config.workingDirectory)).toEqual([path.join(workspace, target.folder), archived]);
    expect(runtime.opened[0].calls('session.detach')).toHaveLength(1);
    await finish();

    moveSpaceFolder(workspace, target.folder, false);
    ok(await sendChatMessage(agentId, 'And now?'));
    expect(runtime.last.config.workingDirectory).toBe(path.join(workspace, target.folder));
    await finish();

    fs.rmSync(path.join(workspace, target.folder), { recursive: true });
    expect(await sendChatMessage(agentId, 'Still there?')).toEqual({ error: expect.stringContaining('no longer exists') });
    expect(await getAgentDetail(agentId)).toMatchObject({ status: 'completed' });
  });

  it('only gives up a cloud session that is really gone, and then asks again before anything happens here', async () => {
    const agentId = await launchInCloud();
    await finish();
    await restart();
    const before = row(agentId)?.session_id;
    runtime.connect.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND api.github.com'));
    expect(await sendChatMessage(agentId, 'Go on')).toEqual({ error: expect.stringContaining('could not be reached') });
    expect(row(agentId)).toMatchObject({ session_id: before, run_location: 'cloud' });

    runtime.connect.mockRejectedValueOnce(new Error('Session not found: x'));
    ok(await sendChatMessage(agentId, 'Go on'));
    expect(runtime.last.config).not.toHaveProperty('cloud');
    expect(row(agentId)).toMatchObject({ run_location: 'local', yolo_mode: false });
    void ask(runtime.last, shell('make'));
    await flush();
    expect(listPendingInteractions().approvals).toHaveLength(1);

    // From now on it is an ordinary worker on this computer.
    await restart();
    ok(await sendChatMessage(agentId, 'And now?'));
    expect(runtime.connect).toHaveBeenCalledTimes(2);
  });

  it('keeps a changed model, also for a worker that is not running', async () => {
    const agentId = await launch(dev, { model: 'gpt-5' });
    expect(await setAgentModel(agentId, 'opus')).toEqual({});
    expect(runtime.last.calls('session.model.switchTo')).toMatchObject([{ modelId: 'opus' }]);
    expect(row(agentId)?.model).toBe('opus');
    await abortAgent(agentId);
    expect(await setAgentModel(agentId, 'gpt-5')).toEqual({});
    ok(await sendChatMessage(agentId, 'Go on'));
    expect(runtime.last.config.model).toBe('gpt-5');
    runtime.last.replies['session.model.switchTo'] = new Error('That model is not available');
    expect(await setAgentModel(agentId, 'nope')).toEqual({ error: 'That model is not available' });
    expect(row(agentId)?.model).toBe('gpt-5');
  });
});

// ── What happens in a session ─────────────────────────────────

describe('a session at work', () => {
  it('counts turns that start in a terminal or on GitHub', async () => {
    const agentId = await launch(dev);
    await finish();
    const { emit } = runtime.last;
    emit('user.message', { messageId: 'typed-elsewhere', content: 'One more thing' });
    emit('assistant.turn_start', { turnId: '0' });
    emit('session.idle');
    // Nothing settled in between, and still the end of the turn is not missed.
    await flush();
    expect(sent('agent:status-changed').map(({ status }) => status)).toContain('running');
    expect(sent('agent:completed')).toHaveLength(2);
    expect(row(agentId)?.status).toBe('completed');
    expect(chat(agentId)).toContainEqual(expect.objectContaining({ type: 'user.message', content: 'One more thing', messageId: 'typed-elsewhere' }));
  });

  it('takes prompts down when the turn is over, without sending a late answer', async () => {
    const agentId = await launch(dev);
    const decision = ask(runtime.last, shell('make'));
    await flush();
    expect(row(agentId)?.status).toBe('waiting-approval');
    expect(await sendChatMessage(agentId, 'Hello?')).toEqual({ error: expect.stringContaining('waiting for your answer') });
    await finish();
    expect(await decision).toEqual({ kind: 'no-result' });
    expect(listPendingInteractions().approvals).toEqual([]);
    expect(row(agentId)?.status).toBe('completed');
  });

  it('turns the sandbox off for everything it was holding back', async () => {
    const agentId = await launch(boxed);
    const outside = () => ask(runtime.last, { ...shell('touch /elsewhere'), requestSandboxBypass: true } as PermissionRequest);
    const decisions = [outside(), outside()];
    await flush();
    const [{ requestId }] = listPendingInteractions().sandboxBlocks;
    expect(await resolveSandboxBlock(agentId, requestId, 'disable')).toEqual({ ok: true });
    expect(await Promise.all(decisions)).toMatchObject([{ result: { kind: 'approve-once' } }, { result: { kind: 'approve-once' } }]);
    expect(runtime.last.calls('session.options.update')).toMatchObject([{ permissions: { sandbox: { enabled: false } } }]);
    expect(await getAgentDetail(agentId)).toMatchObject({ sandboxed: false });
    // It is back after a restart: turning it off was for this session.
    await restart();
    ok(await sendChatMessage(agentId, 'Go on'));
    expect(runtime.last.config.permissions?.sandbox).toMatchObject({ enabled: true });
    runtime.last.replies['session.options.update'] = { success: false };
    expect(await disableSandboxForSession(agentId)).toEqual({ error: 'The sandbox could not be turned off. Try again.' });
    expect(await getAgentDetail(agentId)).toMatchObject({ sandboxed: true });
  });

  it('answers what is already waiting when automatic approval is turned on', async () => {
    const agentId = await launch(dev);
    const decision = ask(runtime.last, shell('make'));
    await flush();
    expect(await setAgentYolo(agentId, true)).toEqual({ ok: true });
    expect(await decision).toMatchObject({ result: { kind: 'approve-once' } });
    expect(row(agentId)).toMatchObject({ yolo_mode: true, status: 'running' });
  });
});

describe('sub-agents', () => {
  async function withSubagent(agent = dev) {
    const agentId = await launch(agent);
    const opened = agent.ephemeral ? ephemeral.last : runtime.last;
    opened.emit('tool.execution_start', { toolCallId: 'task', toolName: 'task', arguments: { prompt: 'look around' } });
    opened.emit('subagent.started', { toolCallId: 'task', agentName: 'explore', agentDisplayName: 'Explore', agentDescription: 'Looks around' }, { agentId: 'sub' });
    opened.emit('assistant.message', { messageId: 'inner', content: 'I found it', toolRequests: [] }, { agentId: 'sub' });
    opened.emit('tool.execution_start', { toolCallId: 'inner-call', toolName: 'grep', arguments: { pattern: 'x' } }, { agentId: 'sub' });
    opened.emit('session.idle', {}, { agentId: 'sub' });
    await flush();
    return { agentId, opened };
  }

  it('keeps what a sub-agent does out of its parent\'s chat, transcript and status', async () => {
    const { agentId } = await withSubagent();
    expect(chat(agentId).map(({ type }) => type)).toEqual(['tool.start', 'subagent.started']);
    expect(row(agentId)?.status).toBe('running');
    const { items } = await getAgentHistoryPage(agentId);
    expect(items).toMatchObject([{ type: 'tool_call', toolName: '__subagent__', args: { agentId: 'sub' } }]);
    expect(await subagentTracker.readSubagent(agentId, 'sub')).toMatchObject({
      displayName: 'Explore', status: 'running', turns: [{ response: 'I found it' }], toolCalls: [{ toolName: 'grep' }],
    });
    await vi.waitFor(() => expect(env.sent.some(([channel]) => channel === `subagent:changed:${agentId}`)).toBe(true), 2_000);
  });

  it.each([dev, ghost])('ends with the agent that started it, and keeps what it did (@$handle)', async agent => {
    const { agentId } = await withSubagent(agent);
    await abortAgent(agentId);
    const ended = { status: 'cancelled', turns: [{ response: 'I found it' }], toolCalls: [{ toolName: 'grep', completed: true }] };
    expect(await subagentTracker.readSubagent(agentId, 'sub')).toMatchObject(ended);
    await restart();
    const saved = await subagentTracker.readSubagent(agentId, 'sub');
    if (agent.ephemeral) expect(saved).toBeNull();
    else expect(saved).toMatchObject(ended);
  });

  it('ends when whim closes, also when the agent that started it was done', async () => {
    const { agentId, opened } = await withSubagent();
    await finish(opened);
    await restart();
    expect(await subagentTracker.readSubagent(agentId, 'sub')).toMatchObject({ status: 'cancelled', turns: [{ response: 'I found it' }] });
    expect(row(agentId)?.status).toBe('completed');
  });

  it('passes on messages and stops, and says so when it is too late', async () => {
    const { agentId, opened } = await withSubagent();
    opened.replies['session.tasks.sendMessage'] = { sent: true };
    opened.replies['session.tasks.cancel'] = { cancelled: true };
    expect(await messageSubagent(agentId, 'sub', 'Also check the tests')).toEqual({ success: true });
    expect(opened.calls('session.tasks.sendMessage')).toMatchObject([{ id: 'sub', message: 'Also check the tests' }]);
    expect(await cancelSubagent(agentId, 'sub')).toEqual({ success: true });

    opened.replies['session.tasks.sendMessage'] = { sent: false, error: 'no such task' };
    opened.replies['session.tasks.cancel'] = { cancelled: false };
    const ended = { success: false, error: 'This sub-agent has ended, so it can no longer be reached.' };
    expect(await messageSubagent(agentId, 'sub', 'Hello?')).toEqual(ended);
    expect(await cancelSubagent(agentId, 'sub')).toEqual(ended);
    await restart();
    expect(await messageSubagent(agentId, 'sub', 'Hello?')).toEqual(ended);
  });
});

// ── Stopping, closing, coming back ────────────────────────────

describe('stopping and removing', () => {
  it('stops for good only what really stopped', async () => {
    const local = await launch(dev);
    runtime.last.replies['session.abort'] = new Error('already gone');
    await abortAgent(local);
    expect(row(local)).toMatchObject({ status: 'failed', summary: 'Stopped by user' });

    const cloud = await launchInCloud();
    runtime.last.replies['session.abort'] = new Error('network down');
    await expect(abortAgent(cloud)).rejects.toThrow('may still be running');
    await expect(deleteAgent(cloud)).rejects.toThrow('may still be running');
    expect(row(cloud)?.status).toBe('running');
    await finish(runtime.last, 'Still here.');
    expect(row(cloud)?.status).toBe('completed');
  });

  it('stops a worker whose session is still being created as soon as there is one', async () => {
    const { id, folder } = space('Plan');
    let release!: () => void;
    runtime.create = () => new Promise<void>(resolve => { release = resolve; });
    const launched = launchCommentAgent(id, 'help', 'Plan', {}, dev, 'thread', workspace, folder);
    await flush();
    const [{ agentId, status }] = await listAgents(id);
    expect(status).toBe('running');
    await abortAgent(agentId);
    expect(row(agentId)?.status).toBe('failed');
    release();
    expect(await launched).toEqual({ error: 'This worker was stopped before it started.' });
    expect(runtime.last.calls('session.send')).toEqual([]);
    expect(runtime.last.calls('session.abort')).toHaveLength(1);
  });

  it('removes everything about a worker, and closes the session of one that had finished', async () => {
    const agentId = await launch(dev);
    await finish();
    expect(database.listAgentChatEvents(agentId)).not.toEqual([]);
    await deleteAgent(agentId);
    expect(runtime.last.calls('session.detach')).toHaveLength(1);
    expect(runtime.last.calls('session.abort')).toEqual([]);
    expect(removeRuntimeHistory).toHaveBeenCalledWith(agentId);
    expect(runtime.client.deleteSession).toHaveBeenCalledWith(runtime.last.session.sessionId);
    expect(row(agentId)).toBeNull();
    runtime.last.emit('assistant.message', { messageId: 'late', content: 'late' });
    await flush();
    expect(database.listAgentChatEvents(agentId)).toEqual([]);
    expect(await getAgentDetail(agentId)).toBeNull();
  });

  it('only stops following what does not run in whim', async () => {
    const saved = (id: string, source: 'cca' | 'cli') => database.createAgentSession({
      id, session_id: id, space_id: null, prompt: 'x', status: 'running', summary: '', working_dir: workspace, source,
      persona_handle: null, quoted_text: null, run_location: source === 'cca' ? 'cloud' : 'local', created_at: '1', updated_at: '1',
    });
    saved('job', 'cca');
    saved('terminal', 'cli');
    await abortAgent('job');
    await abortAgent('terminal');
    expect(stopCloudJobPoller).toHaveBeenCalledWith('job');
    expect(row('job')?.summary).toContain('may still be running on GitHub');
    expect(row('terminal')?.summary).toContain('may still be open in a terminal');
  });
});

describe('closing whim and opening it again', () => {
  it('leaves agents at GitHub running, and never waits for one that cannot be reached', async () => {
    const local = await launch(dev);
    const cloud = await launchInCloud();
    const inCloud = runtime.last;
    const answered = vi.fn();
    void Promise.resolve(ask(inCloud, shell('make', { managedApprovalRequired: true }))).then(answered);
    const shortLived = launchQuickAgent('x', workspace, persona('mist', { runLocation: 'cloud', ephemeral: true }));
    await flush();
    const unreachable = runtime.last;
    unreachable.emit('session.start', { sessionId: 'x' });
    await shortLived;
    unreachable.replies['session.abort'] = () => new Promise(() => {});

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stopped = stopWorkspaceAgents();
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await stopped;
    await flush();
    expect(row(local)).toMatchObject({ status: 'failed', summary: RESTART_INTERRUPTION_SUMMARY });
    expect(row(cloud)?.status).toBe('waiting-approval');
    expect(inCloud.calls('session.abort')).toEqual([]);
    expect(unreachable.calls('session.abort')).toHaveLength(1);
    // Closing whim is not an answer.
    expect(answered).not.toHaveBeenCalled();
  });

  it('follows cloud agents again, asks what they are waiting for, and notes what has ended', async () => {
    const waiting = await launchInCloud();
    const done = await launchInCloud();
    const gone = await launchInCloud();
    const sessionOf = (agentId: string) => row(agentId)!.session_id;
    const { emit } = runtime.opened[0];
    emit('permission.requested', { requestId: 'open', permissionRequest: shell('deploy', { managedApprovalRequired: true }) });
    await flush();
    await restart();

    const history = (type: string, data: object) => ({ id: `h-${++count}`, type, timestamp: '2026-01-01T00:00:00Z', parentId: null, data }) as unknown as SessionEvent;
    runtime.connect.mockImplementation(async ({ sessionId }) => {
      if (sessionId === sessionOf(gone)) throw new Error(`Session not found: ${sessionId}`);
      const atWork = sessionId === sessionOf(waiting);
      runtime.events = atWork
        ? [history('permission.requested', { requestId: 'answered', permissionRequest: shell('ls') }), history('permission.completed', { requestId: 'answered', result: { kind: 'approved' } }),
          history('permission.requested', { requestId: 'open', permissionRequest: shell('deploy', { managedApprovalRequired: true }) })]
        : [history('assistant.message', { messageId: 'm', content: 'Finished while you were away.' })];
      runtime.replies['session.metadata.activity'] = { abortable: atWork, hasActiveWork: atWork };
    });
    env.primary = null;
    await reconcileStaleAgents();
    expect(runtime.connect).not.toHaveBeenCalled();
    env.primary = runtime.client;
    // Copilot was started while another workspace was open.
    workspaceContext.run(-1, () => env.started.forEach(listener => listener()));
    await flush();
    await flush();

    expect(listPendingInteractions().approvals).toMatchObject([{ agentId: waiting, requestId: 'open', detail: 'deploy' }]);
    expect(row(waiting)?.status).toBe('waiting-approval');
    expect(row(done)?.status).toBe('completed');
    expect(row(gone)?.status).toBe('failed');
    const followed = runtime.opened.find(({ resumed, session }) => resumed && session.sessionId === sessionOf(waiting))!;
    expect(followed.config.continuePendingWork).toBe(true);
    approveAgent(waiting, 'open', true);
    await flush();
    expect(followed.calls('session.permissions.handlePendingPermissionRequest')).toMatchObject([
      { requestId: 'open', result: { kind: 'approve-once' }, decisionContext: { source: 'human_response' } },
    ]);
  });

  it('marks what was running here as interrupted, and lets go of old terminal sessions', async () => {
    const saved = (id: string, extra: object) => database.createAgentSession({
      id, session_id: id, space_id: null, prompt: 'x', status: 'running', summary: 'Working', working_dir: workspace, source: 'sdk',
      persona_handle: null, quoted_text: null, run_location: 'local', created_at: '1', updated_at: '1', ...extra,
    });
    saved('crashed', { status: 'waiting-approval' });
    saved('terminal', { source: 'cli' });
    saved('job', { source: 'cca', run_location: 'cloud' });
    saved('finished', { status: 'completed', summary: 'Completed' });
    await reconcileStaleAgents();
    expect(['crashed', 'terminal', 'job', 'finished'].map(id => [row(id)?.status, row(id)?.summary])).toEqual([
      ['failed', RESTART_INTERRUPTION_SUMMARY], ['completed', 'Opened in a terminal'], ['running', 'Working'], ['completed', 'Completed'],
    ]);
  });
});

// ── Remote control ────────────────────────────────────────────

describe('remote control', () => {
  it('starts one agent to steer the others, and off means off for all of them', async () => {
    const worker = await launch(dev);
    const [first, second] = await Promise.all([setAppRemote(true), setAppRemote(true)]);
    expect(first).toEqual(second);
    expect(ok(first).agents).toHaveLength(2);
    expect(runtime.opened).toHaveLength(2);
    const [, supervisor] = runtime.opened;
    // Between requests it is finished, and still shared.
    await finish(supervisor);
    expect(ok(await setAppRemote(true)).agents).toHaveLength(2);
    expect(runtime.opened).toHaveLength(2);
    expect(getAppRemoteStatus()).toMatchObject({ enabled: true, agents: expect.arrayContaining([expect.objectContaining({ agentId: worker })]) });

    expect(await setAppRemote(false)).toEqual({ enabled: false, agents: [] });
    for (const opened of runtime.opened) expect(opened.calls('session.remote.disable')).toHaveLength(1);
    expect(sent('app:remote-changed').at(-1)).toEqual({ enabled: false, agents: [] });
  });

  it('says why GitHub refused, and leaves nothing behind', async () => {
    runtime.replies['session.remote.enable'] = { remoteSteerable: false, started: false, warning: 'Your organization does not allow remote control.' };
    expect(await setAppRemote(true)).toEqual({ error: 'Your organization does not allow remote control.' });
    expect(getAppRemoteStatus()).toEqual({ enabled: false, agents: [] });
    expect((await listAgentsPage()).total).toBe(0);

    setConfigValue('remoteAutoEnable', true);
    const agentId = await launch(dev);
    await flush();
    expect(sent('agent:remote-changed')).toContainEqual(
      { agentId, enabled: false, remoteSteerable: false, error: 'Your organization does not allow remote control.' });
  });

  it('never survives closing whim', async () => {
    ok(await setAppRemote(true));
    await restart();
    expect(getAppRemoteStatus()).toEqual({ enabled: false, agents: [] });
  });

  it('ends when its worker is stopped', async () => {
    const agentId = await launch(dev);
    ok(await enableRemoteControl(agentId));
    await abortAgent(agentId);
    expect(sent('agent:remote-changed').at(-1)).toEqual({ agentId, enabled: false, remoteSteerable: false });
  });

  it('gives out a new link in one step', async () => {
    const agentId = await launch(dev);
    ok(await enableRemoteControl(agentId));
    env.sent.length = 0;
    runtime.last.replies['session.remote.enable'] = { url: 'https://github.com/new', remoteSteerable: true, started: true };
    expect(await resetRemoteControl(agentId)).toEqual({ enabled: true, remoteSteerable: true, url: 'https://github.com/new', changed: true });
    expect(sent('agent:remote-changed')).toHaveLength(1);
    runtime.last.replies['session.remote.enable'] = new Error('Refused');
    expect(await resetRemoteControl(agentId)).toEqual({ error: 'Refused' });
    expect(sent('agent:remote-changed').at(-1)).toMatchObject({ enabled: false });
  });
});

// ── Agents that keep no history ───────────────────────────────

describe('an ephemeral agent', () => {
  it('saves nothing, and can still be read, continued and stopped while whim is open', async () => {
    setConfigValue('remoteAutoEnable', true);
    const { id, folder } = space('Secret plans');
    const agentId = await launch(ghost);
    ok(await launchCommentAgent(id, 'check this', 'plans', {}, ghost, 'thread', workspace, folder));
    expect(runtime.opened).toEqual([]);
    const { config, emit, calls } = ephemeral.opened[0];
    expect(config.state).toMatchObject({ createSessionFsProvider: expect.any(Function), enableCrossSessionStore: false });
    emit('user.message', { messageId: 'u', content: 'Do the thing' });
    emit('subagent.started', { toolCallId: 'task', agentName: 'explore', agentDisplayName: 'Explore', agentDescription: '' }, { agentId: 'sub' });
    emit('tool.execution_start', { toolCallId: 'inner', toolName: 'grep' }, { agentId: 'sub' });
    await finish(ephemeral.opened[0]);

    expect(database.listAgentSessions()).toEqual([]);
    expect(database.listAgentChatEvents(agentId)).toEqual([]);
    expect(database.listSubagentRecords(agentId)).toEqual([]);
    expect(calls('session.remote.enable')).toEqual([]);
    expect(await enableRemoteControl(agentId)).toEqual({ error: expect.stringContaining('keeps no history') });
    expect(await getAgentDetail(agentId)).toMatchObject({ status: 'completed', personaHandle: 'ghost', createdAt: expect.stringMatching(/^2/) });

    ok(await sendChatMessage(agentId, 'Go on'));
    await abortAgent(agentId);
    expect(await getAgentDetail(agentId)).toMatchObject({ status: 'failed', summary: 'Stopped by user' });
    ok(await sendChatMessage(agentId, 'I changed my mind'));
    expect(ephemeral.opened).toHaveLength(2);
    expect(calls('session.send')).toHaveLength(3);
    await deleteAgent(agentId);
    expect(calls('session.detach')).toHaveLength(1);
    expect(await getAgentDetail(agentId)).toBeNull();
  });
});

// ── Agents called from a comment ──────────────────────────────

describe('an agent called from a comment', () => {
  const thread = (id: string, body = 'please check @dev') => ({ id, quote: 'churn', comments: [{ body, updatedAt: '1' }], anchor: {} });
  const replies = (text: string, id = 'thread') => splitComments(text).threads.find(entry => entry.id === id)?.comments.slice(1).map(({ body }) => body);

  async function comment(agent = dev, { threadId = 'thread', text = '# Notes\n\nchurn is up' } = {}) {
    const target = space('Notes', text);
    fs.writeFileSync(target.canvas, joinComments(text, [thread('thread'), thread('other')]));
    const { agentId } = ok(await launchCommentAgent(target.id, 'please check @dev', 'churn', {}, agent, threadId, workspace, target.folder));
    return { ...target, agentId, opened: agent.ephemeral ? ephemeral.last : runtime.last };
  }

  it.each([dev, ghost])('answers in the thread, whether or not the canvas is open (@$handle)', async agent => {
    const { id, agentId, read, opened, canvas } = await comment(agent);
    expect(opened.calls('session.send')).toMatchObject([{ prompt: 'please check @dev', attachments: [{ path: canvas }] }]);
    expect(isAgentWorkingIn(id)).toBe(true);
    await finish(opened, 'It went up by 3%.');
    expect(isAgentWorkingIn(id)).toBe(false);
    expect(replies(read())).toEqual([`@${agent.handle}: It went up by 3%.`]);
    expect(replies(read(), 'other')).toEqual([]);
    expect(splitComments(read()).body).toBe('# Notes\n\nchurn is up');
    expect(sent('canvas:content-updated')).toEqual([{ spaceId: id, content: read() }]);
    // What follows in its chat also belongs to the thread.
    ok(await sendChatMessage(agentId, 'Since when?'));
    await finish(opened, 'Since May.');
    expect(replies(read())).toHaveLength(2);
  });

  it('says that it changed the canvas only when it did', async () => {
    const { read, canvas, opened, agentId } = await comment();
    // The user keeps writing meanwhile.
    fs.writeFileSync(canvas, read().replace('churn is up', 'churn is up a lot'));
    await finish(opened, 'Looks right.');
    ok(await sendChatMessage(agentId, 'Fix the number'));
    opened.emit('tool.execution_start', { toolCallId: 'e', toolName: 'edit', arguments: { path: canvas } });
    fs.writeFileSync(canvas, read().replace('a lot', 'by 3%'));
    await finish(opened, 'Corrected it.');
    expect(replies(read())).toEqual(['@dev: Looks right.', '@dev: I changed this canvas.\n\nCorrected it.']);
  });

  it('says that it stopped because the user refused something, and never repeats an answer', async () => {
    const { agentId, read, opened } = await comment();
    opened.emit('assistant.message', { messageId: 'm', content: 'Let me check.' });
    void ask(opened, shell('make'));
    await flush();
    approveAgent(agentId, listPendingInteractions().approvals[0].requestId, false);
    await flush();
    opened.emit('session.idle');
    await flush();
    expect(replies(read())).toEqual(["@dev: Let me check.\n\nI stopped here, because you didn't allow the next step."]);
    expect(row(agentId)?.summary).toContain("didn't allow");
    ok(await sendChatMessage(agentId, 'Never mind'));
    opened.emit('session.idle');
    await flush();
    expect(replies(read())?.at(-1)).toBe('@dev: Done.');
    expect(row(agentId)?.summary).toBe('Completed');
  });

  it('hears in the thread how a job at GitHub ended', async () => {
    const { id, canvas, read } = space('Notes');
    fs.writeFileSync(canvas, joinComments('# Notes', [thread('thread', 'please fix @pr'), thread('other')]));
    database.createAgentSession({
      id: 'job', session_id: 'job', space_id: id, prompt: 'please fix @pr', status: 'running', summary: '', working_dir: workspace,
      source: 'cca', persona_handle: 'pr', quoted_text: null, comment_thread_id: 'thread', run_location: 'cloud', created_at: '1', updated_at: '1',
    });
    await startCloudJobPoller('job', 'octo', 'app', '1', 'token');
    expect(replies(read())).toEqual(['@pr: Pull request: https://github.com/octo/app/pull/7']);
    expect(replies(read(), 'other')).toEqual([]);
  });

  it('does not bring back a thread the user deleted', async () => {
    const { read, canvas, opened } = await comment();
    fs.writeFileSync(canvas, joinComments('# Notes\n\nchurn is up', [thread('other')]));
    const before = read();
    await finish(opened);
    expect(read()).toBe(before);
  });

  it('shows how it is doing to a canvas that opens later, one agent for each thread', async () => {
    const { id, folder, agentId, opened } = await comment();
    expect(await getCanvasAgentState(id)).toMatchObject([{ agentId, threadId: 'thread', personaHandle: 'dev', status: 'active', pendingInteractions: [] }]);
    void ask(opened, shell('make'));
    await flush();
    expect(await getCanvasAgentState(id)).toMatchObject([{ status: 'waiting', pendingInteractions: [{ kind: 'approval', detail: 'make' }] }]);
    await new Promise(resolve => { setTimeout(resolve, 2); });
    const { agentId: later } = ok(await launchCommentAgent(id, 'again', 'churn', {}, dev, 'thread', workspace, folder));
    expect((await getCanvasAgentState(id)).map(state => state.agentId)).toEqual([later]);
    await restart();
    expect(await getCanvasAgentState(id)).toMatchObject([{ agentId: later, status: 'failed' }]);
  });

  it('still belongs to its page and thread after a restart', async () => {
    const { id, folder } = space('Notes');
    const pageFile = path.join(workspace, folder, 'research.md');
    fs.writeFileSync(pageFile, joinComments('# Research', [thread('thread')]));
    const pageId = `__page__${id}/research`;
    const { agentId } = ok(await launchCommentAgent(pageId, 'please check @dev', 'Research', {}, dev, 'thread', workspace, folder,
      { documentPath: pageFile, documentDisplayName: 'research.md', documentLabel: 'child page document' }));
    await restart();
    ok(await sendChatMessage(agentId, 'Go on'));
    expect((runtime.last.config.systemMessage as { content: string }).content).toMatch(/comment on a child page document[\s\S]*research\.md/);
    void ask(runtime.last, shell('make'));
    await flush();
    expect(listPendingInteractions().approvals).toMatchObject([{ spaceId: pageId, threadId: 'thread' }]);
    await finish(runtime.last, 'Checked.');
    expect(replies(fs.readFileSync(pageFile, 'utf-8'))).toEqual(['@dev: Checked.']);
  });
});

// ── Reports and scheduled runs ────────────────────────────────

describe('a report made from a comment', () => {
  const analyst = persona('analyst', { canvas: true });
  const call = (id: string, body = '') => ({ id, quote: 'churn', comments: [{ body, updatedAt: '1' }], anchor: {} });

  /** The agent opens its report canvas, writes the page and publishes it. */
  async function publish(opened: Opened, dir: string, html: string, input: object = {}) {
    const [canvas] = opened.config.canvases!.definitions as any[];
    const context = { sessionId: opened.session.sessionId, extensionId: 'whim', canvasId: canvas.id, instanceId: `instance-${++count}` };
    await canvas.open({ ...context, input: { title: 'Churn drivers' } });
    fs.writeFileSync(path.join(dir, 'report.html'), html);
    const result = await canvas.actionHandlers.get('publish')({
      ...context, actionName: 'publish', input: { path: 'report.html', title: 'Churn drivers', status: '3 drivers', ...input },
    });
    expect(result.ok).toBe(true);
    return result.artifactId as string;
  }

  it('is asked for, belongs to its thread, and is what the reply links to', async () => {
    const { id, folder, canvas, read } = space('Notes');
    const dir = path.join(workspace, folder);
    fs.writeFileSync(canvas, joinComments('# Notes', [call('one'), call('two')]));
    const run = async (threadId: string, html: string, input?: object) => {
      ok(await launchCommentAgent(id, 'analyse this', 'churn', {}, analyst, threadId, workspace, folder));
      const { config } = runtime.last;
      expect(config.canvases?.requestRenderer).toBe(true);
      expect((config.systemMessage as { content: string }).content).toContain('## Report artifact (required)');
      // The tools that file the report are the reason it was called. Nothing else runs unasked.
      expect(await ask(runtime.last, { kind: 'custom-tool', toolName: 'open_canvas', toolDescription: '', toolCallId: 'x' })).toMatchObject({ result: { kind: 'approve-once' } });
      void ask(runtime.last, shell('make'));
      await flush();
      expect(listPendingInteractions().approvals).toHaveLength(1);
      const artifact = await publish(runtime.last, dir, html, input);
      await finish(runtime.last, 'Here is what I found.');
      return artifact;
    };
    const first = await run('one', '<p>one</p>', { artifactId: 'made-up-by-the-model' });
    const second = await run('two', '<p>two</p>');
    expect(await run('one', '<p>one again</p>')).toBe(first);
    expect(fs.readdirSync(path.join(dir, 'reports')).sort()).toEqual([first, second].sort());
    expect(fs.readFileSync(path.join(dir, 'reports', first, 'index.html'), 'utf-8')).toContain('one again');

    const { body, threads } = splitComments(read());
    const link = (artifact: string) => `whim://artifact/${id}/${artifact}`;
    // One link for each report, however often it was made anew.
    for (const artifact of [first, second]) expect(body.split(link(artifact))).toHaveLength(2);
    expect(threads.map(({ comments }) => comments.slice(1).map(comment => comment.body))).toEqual([
      [`@analyst: [Churn drivers](${link(first)}): 3 drivers`, `@analyst: [Churn drivers](${link(first)}): 3 drivers`],
      [`@analyst: [Churn drivers](${link(second)}): 3 drivers`],
    ]);

    ok(await launchCommentAgent(id, 'fix this', 'churn', {}, dev, 'one', workspace, folder));
    expect(runtime.last.config).not.toHaveProperty('canvases');
  });

  it('on a page is kept with the space, and linked from the page', async () => {
    const { id, folder, read } = space('Notes');
    const page = path.join(workspace, folder, 'research.md');
    fs.writeFileSync(page, joinComments('# Research', [call('one')]));
    ok(await launchCommentAgent(`__page__${id}/research`, 'analyse this', 'churn', {}, analyst, 'one', workspace, folder,
      { documentPath: page, documentDisplayName: 'research.md', documentLabel: 'child page document' }));
    const artifact = await publish(runtime.last, path.join(workspace, folder), '<p>churn</p>');
    expect(fs.existsSync(path.join(workspace, folder, 'reports', artifact, 'index.html'))).toBe(true);
    expect(fs.readFileSync(page, 'utf-8')).toContain(`whim://artifact/${id}/${artifact}`);
    expect(read()).not.toContain('whim://artifact');
  });
});

describe('a scheduled run', () => {
  const digest = '---\ncanvas_artifacts: false\nskill_invocation:\n  instruction_snapshot: skill-instructions.md\n---\n# Missed messages\n';
  const scheduledRun = {
    scheduleId: 'schedule', runId: 'run', scheduledAt: '2026-09-07T16:00:00.000Z', timeZone: 'UTC', readOnlyServers: ['chat'], manual: true,
  };
  const search = { kind: 'mcp', serverName: 'chat', toolName: 'search', toolTitle: 'Search', readOnly: true, toolCallId: 'search' } as PermissionRequest;
  const tool = (opened: Opened, name: string) => {
    const found = opened.config.tools?.definitions?.find(definition => definition.name === name);
    return (args: object) => found!.handler!(args, {} as never);
  };
  async function start() {
    env.servers = { chat: { type: 'local', command: 'chat', args: [] }, unrelated: { type: 'local', command: 'other', args: [] } };
    const target = space('Missed messages', digest);
    const { agentId } = ok(await launchDocumentAgent(target.id, workspace, target.folder, { scheduledRun }));
    return { ...target, agentId, opened: runtime.last };
  }

  it('has only its sources and the tool that saves its result, and never waits for anybody', async () => {
    const { agentId, opened, read } = await start();
    const { config } = opened;
    expect(Object.keys(config.mcp?.servers ?? {})).toEqual(['chat']);
    expect(config.tools?.definitions?.map(({ name }) => name)).toEqual(['publish_scheduled_result', 'edit_scheduled_result']);
    expect(config.tools?.availableTools).not.toContain('builtin:bash');
    expect((config.systemMessage as { content: string }).content).toContain('unattended scheduled task');
    expect(await ask(opened, search)).toMatchObject({ result: { kind: 'approve-once' } });
    expect(await ask(opened, shell('make'))).toMatchObject({ result: { kind: 'reject' } });
    expect(await config.interaction!.onUserInputRequest!({ question: 'Which chat?' }, { sessionId: 's' })).toMatchObject({ answer: expect.stringContaining('Nobody') });
    expect(await sendChatMessage(agentId, 'Remove this item')).toEqual({ error: expect.stringContaining('scheduled run is still going') });

    await tool(opened, 'publish_scheduled_result')({
      body: 'Three people wrote.', summary: '3 messages need a reply', outcome: 'ready', coverage: [{ source: 'chat', status: 'searched', detail: 'All channels' }],
    });
    await finish(opened);
    expect(read()).toContain('Three people wrote.');
    expect(row(agentId)).toMatchObject({ status: 'completed' });
  });

  it('becomes an ordinary conversation about its result, also after a restart', async () => {
    const { agentId, opened, read } = await start();
    await tool(opened, 'publish_scheduled_result')({
      body: 'Three people wrote.', summary: 'Ready', outcome: 'ready', coverage: [{ source: 'chat', status: 'searched', detail: 'All channels' }],
    });
    await finish(opened);
    const edit = (session: Opened, body: string) => tool(session, 'edit_scheduled_result')({ body });
    // The runtime would only say that the tool failed, so the reason comes as a result.
    const refused = { resultType: 'failure', textResultForLlm: expect.stringContaining('requires an active user follow-up') };
    expect(await edit(opened, 'Too soon')).toMatchObject(refused);

    ok(await sendChatMessage(agentId, 'Only the first one'));
    void ask(opened, search);
    await flush();
    expect(listPendingInteractions().approvals).toHaveLength(1);
    await edit(opened, 'One person wrote.');
    await finish(opened);
    expect(read()).toContain('One person wrote.');
    expect(await edit(opened, 'Too late')).toMatchObject(refused);

    await restart();
    ok(await sendChatMessage(agentId, 'Nobody wrote'));
    expect(runtime.last.config.tools).toMatchObject({ definitions: [{ name: 'edit_scheduled_result' }], availableTools: expect.not.arrayContaining(['custom:publish_scheduled_result']) });
    expect((runtime.last.config.systemMessage as { content: string }).content).toContain('not another scheduled run');
    await edit(runtime.last, 'Nobody wrote.');
    expect(read()).toContain('Nobody wrote.');
  });

  it('needs an agent that works on this computer and may write the result', async () => {
    const target = space('Missed messages', digest);
    const run = (personaHandle: string) => launchDocumentAgent(target.id, workspace, target.folder, { scheduledRun, personaHandle });
    expect(await run('pr')).toEqual({ error: expect.stringContaining('works on this computer') });
    expect(await run('cloudy')).toEqual({ error: expect.stringContaining('works on this computer') });
    setConfigValue('personas', [persona('locked', { sandboxed: true, sandboxPolicyOverride: { ...DEFAULT_SANDBOX_POLICY, scopeToSpaceFolder: false } })]);
    expect(await run('locked')).toEqual({ error: expect.stringContaining('sandbox of @locked') });
    expect(runtime.opened).toEqual([]);
  });
});

// ── Conversations and lists ───────────────────────────────────

describe('the conversation of a worker', () => {
  const said = (id: string, content = id) => ({ id, type: 'assistant.message', timestamp: '2026-01-01T00:00:00Z', parentId: null, data: { messageId: id, content } }) as unknown as SessionEvent;
  const save = (agentId: string, ...events: SessionEvent[]) => events.forEach(({ id, type, timestamp, data }) => (
    database.appendAgentChatEvent(agentId, { event_id: id, type, timestamp, payload: JSON.stringify(data) })));
  const texts = (page: { items: any[] }) => page.items.map(item => item.content ?? item.message);
  const NOTE = expect.stringContaining('may be incomplete');
  /** A worker from a version that did not save everything. */
  const legacy = (source: 'sdk' | 'cli' = 'sdk', extra: object = {}) => {
    const id = `legacy-${++count}`;
    database.createAgentSession({
      id, session_id: `runtime-${id}`, space_id: null, prompt: 'x', status: 'completed', summary: '', working_dir: workspace, source,
      persona_handle: null, quoted_text: null, run_location: 'local', created_at: '1', updated_at: '1', ...extra,
    });
    return id;
  };
  /** The runtime hands out its events two at a time. */
  const serve = (...events: SessionEvent[]) => {
    runtime.replies['session.eventLog.read'] = ({ cursor }: { cursor?: string }) => {
      const start = Number(cursor ?? 0);
      const batch = events.slice(start, start + 2);
      return { events: batch, cursor: String(start + batch.length), hasMore: start + batch.length < events.length };
    };
  };

  it('is read from what whim saved, without loading the session or needing its agent', async () => {
    const agentId = await launch(boxed);
    await finish(runtime.last, 'All of it.');
    await restart();
    ok(await sendChatMessage(agentId, 'And then?'));
    await finish(runtime.last, 'That was it.');
    await restart();
    setConfigValue('personas', []);
    expect(texts(await getAgentHistoryPage(agentId))).toEqual(['All of it.', 'That was it.']);
    expect(runtime.opened).toHaveLength(2);
    expect(runtime.last.calls('session.eventLog.read')).toEqual([]);
  });

  it.each(['sdk', 'cli'] as const)('is completed from the runtime when whim only saved the end of it (%s)', async source => {
    const agentId = legacy(source);
    const all = ['one', 'two', 'three', 'four'].map(text => said(text));
    save(agentId, all[2], all[3]);
    serve(...all);
    runtime.resume = () => { throw new Error('Runtime offline'); };
    const partial = await getAgentHistoryPage(agentId, { limit: 1 });
    expect(texts(partial)).toEqual(['four', NOTE]);
    expect(texts(await getAgentHistoryPage(agentId, { cursor: partial.nextCursor!, limit: 1 }))).toEqual(['three']);
    expect(row(agentId)?.session_id).toBe(`runtime-${agentId}`);

    runtime.resume = () => undefined;
    // Two clients can open it at once.
    let [page] = await Promise.all([getAgentHistoryPage(agentId, { limit: 1 }), getAgentHistoryPage(agentId, { limit: 1 })]);
    const recovered = [...page.items];
    while (page.nextCursor) {
      page = await getAgentHistoryPage(agentId, { cursor: page.nextCursor, limit: 1 });
      recovered.unshift(...page.items);
    }
    expect(texts({ items: recovered })).toEqual(['one', 'two', 'three', 'four']);
    expect(runtime.opened).toMatchObject([{ resumed: true }]);
    expect(runtime.last.calls('session.send')).toEqual([]);
  });

  it('never replaces a session just to read it, and says so when there is nothing to show', async () => {
    runtime.resume = () => { throw new Error('Session unavailable'); };
    const agentId = legacy();
    await expect(getAgentHistoryPage(agentId)).rejects.toThrow('Session unavailable');
    expect(runtime.opened).toEqual([]);
    expect(row(agentId)?.session_id).toBe(`runtime-${agentId}`);
  });

  it('keeps what was saved of a session that was replaced', async () => {
    const agentId = legacy();
    save(agentId, said('before'));
    runtime.resume = () => { throw new Error('Session not found'); };
    ok(await sendChatMessage(agentId, 'Go on'));
    await finish(runtime.last, 'after');
    expect(texts(await getAgentHistoryPage(agentId))).toEqual(['before', 'after', NOTE]);
  });

  it('gives its note a page of its own when there is no room left', async () => {
    const agentId = legacy();
    save(agentId, said('large', 'x'.repeat(4 * 1024 * 1024 - 300)));
    runtime.resume = () => { throw new Error('Runtime offline'); };
    const note = await getAgentHistoryPage(agentId);
    expect(texts(note)).toEqual([NOTE]);
    const older = await getAgentHistoryPage(agentId, { cursor: note.nextCursor! });
    expect(older.items).toMatchObject([{ id: 'assistant:large' }]);
    expect(older).toMatchObject({ total: 2, nextCursor: null });
  });

  it('of an ephemeral agent never reaches the disk', async () => {
    const agentId = await launch(ghost);
    ephemeral.last.replies['session.eventLog.read'] = { events: [said('secret')], cursor: 'end', hasMore: false };
    expect(texts(await getAgentHistoryPage(agentId))).toEqual(['secret']);
    expect(database.listAgentChatEvents(agentId)).toEqual([]);
    expect(appendRuntimeHistory).toHaveBeenCalled();
  });
});

describe('lists of workers', () => {
  it('show saved workers as they are right now, and the ones that are not saved', async () => {
    const { id, folder } = space('Plan');
    const quick = await launch(dev);
    const secret = await launch(ghost);
    const { agentId: called } = ok(await launchCommentAgent(id, 'help', 'Plan', {}, boxed, 'thread', workspace, folder));
    void ask(runtime.last, shell('make'));
    await flush();

    const { items, total, counts } = await listAgentsPage();
    expect(total).toBe(3);
    expect(counts).toMatchObject({ running: 2, waiting: 1 });
    const shown = new Map(items.map(item => [item.agentId, item]));
    expect(shown.get(called)).toMatchObject({
      status: 'waiting-approval', pendingPermissionKind: 'shell', pendingIntention: 'Run it', sandboxed: true, quotedText: 'Plan', spaceTitle: 'Plan',
    });
    expect(shown.get(quick)).toMatchObject({ status: 'running', sandboxed: false, spaceId: '__workspace__' });
    let page = await listAgentsPage({ limit: 1 });
    const ids = page.items.map(item => item.agentId);
    while (page.nextCursor) ids.push(...(page = await listAgentsPage({ limit: 1, cursor: page.nextCursor })).items.map(item => item.agentId));
    expect(ids.sort()).toEqual([quick, secret, called].sort());
    expect((await listAgents(id)).map(item => item.agentId)).toEqual([called]);

    await finish(ephemeral.last);
    const active = await listAgentsPage({ activeOnly: true });
    expect(active).toMatchObject({ total: 2, nextCursor: null });
    expect(active.items.map(item => item.agentId).sort()).toEqual([quick, called].sort());
  });
});
