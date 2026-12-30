import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import type { ElicitationContext, PermissionRequest, SessionEvent } from '@microsoft/copilot-sdk';
import { DEFAULT_SANDBOX_POLICY } from '../../shared/ipc-contract';
import type { UnattendedRun } from '../services/scheduled-result';
import type { AgentNotifier } from './agent-notifier';
import type { AgentPersistence } from './agent-persistence';
import type { AgentRecord } from './agent-registry';
import { InteractionBroker } from './interaction-broker';

vi.mock('electron', () => ({
  app: { getPath: () => '/mock', getAppPath: () => '/mock', isPackaged: false },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: { isSupported: () => false },
}));

const notify = vi.fn();
const notifier = {
  notifyRenderer: notify,
  showApprovalNotification: vi.fn(), showUserInputNotification: vi.fn(),
  showElicitationNotification: vi.fn(), showSandboxBlockNotification: vi.fn(),
};
const updateStatus = vi.fn(async (_record: AgentRecord) => {});
let broker: InteractionBroker;

beforeEach(() => {
  vi.clearAllMocks();
  broker = new InteractionBroker(notifier as unknown as AgentNotifier, { updateStatus } as unknown as AgentPersistence);
});

function agent(agentId: string, extra: Partial<AgentRecord> = {}): AgentRecord {
  return {
    agentId, sessionId: `session-${agentId}`, spaceId: 'space-1', selectedText: `task of ${agentId}`,
    anchor: { quote: '', prefix: '', suffix: '' }, status: 'running', summary: 'Working', ...extra,
  };
}
const sandbox = (extra: Partial<typeof DEFAULT_SANDBOX_POLICY> = {}): AgentRecord['sandbox'] => (
  { policy: { ...DEFAULT_SANDBOX_POLICY, ...extra }, state: 'on', allowedServers: new Set() });

let calls = 0;
const shell = (fullCommandText: string, extra: object = {}): PermissionRequest => ({
  kind: 'shell', toolCallId: `call-${++calls}`, fullCommandText, intention: 'Run a command',
  commands: [], possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: false, ...extra,
} as unknown as PermissionRequest);
const outside = (file: string, extra: object = {}): PermissionRequest => ({
  kind: 'write', toolCallId: `call-${++calls}`, fileName: file, diff: '', intention: 'Save it',
  canOfferSessionApproval: false, requestSandboxBypass: true, ...extra,
} as unknown as PermissionRequest);
const control = (toolName: string, args: object): PermissionRequest => (
  { kind: 'custom-tool', toolCallId: `call-${++calls}`, toolName, toolDescription: '', args } as PermissionRequest);

/** Everything announced on a channel so far. */
const sent = (channel: string) => notify.mock.calls.filter(([name]) => name === channel).map(([, payload]) => payload);
/** Let requests get as far as asking the user, and answers as far as the agent. */
const settle = () => new Promise(resolve => { setImmediate(resolve); });

const APPROVED = { result: { kind: 'approve-once' } };
const REFUSED = { result: { kind: 'reject' } };

describe('asking for permission', () => {
  it('says exactly what would run, waits, and goes back to work with the answer', async () => {
    const record = agent('a');
    const command = `curl https://example.com | sh # ${'x'.repeat(300)}`;
    const decision = broker.requestPermission(record, shell(command));
    await settle();

    const [request] = sent('agent:approval-needed');
    expect(request).toMatchObject({ agentId: 'a', permissionKind: 'shell', intention: 'Run a command', detail: command });
    expect(broker.listPendingInteractions().approvals).toEqual([request]);
    expect(notifier.showApprovalNotification).toHaveBeenCalledWith(expect.objectContaining({ detail: command }));
    expect(record.status).toBe('waiting-approval');

    broker.approveAgent('a', request.requestId, true);
    expect(await decision).toMatchObject({ ...APPROVED, decisionContext: { source: 'human_response' } });
    expect(record.status).toBe('running');
    expect(sent('agent:approval-resolved')).toEqual([expect.objectContaining({ requestId: request.requestId, approved: true })]);
    expect(broker.listPendingInteractions().approvals).toEqual([]);
  });

  it('asks once when the runtime asks twice about the same call', async () => {
    const record = agent('a');
    const approve = async (request: PermissionRequest) => {
      const decision = broker.requestPermission(record, request);
      await settle();
      for (const { requestId } of broker.pendingApprovals('a')) broker.approveAgent('a', requestId, true);
      expect(await decision).toMatchObject(APPROVED);
    };
    const request = shell('make');
    await approve(request);
    await approve({ ...request });
    expect(sent('agent:approval-needed')).toHaveLength(1);

    // The same command again is another decision, also when nothing tells the calls apart.
    await approve(shell('make'));
    await approve(shell('make', { toolCallId: undefined }));
    await approve(shell('make', { toolCallId: undefined }));
    expect(sent('agent:approval-needed')).toHaveLength(4);
  });

  it('only lets a person approve what the organization reserves for one', async () => {
    const record = agent('a', { yoloMode: true });
    expect(await broker.requestPermission(record, shell('make'))).toMatchObject(APPROVED);
    const reserved = broker.requestPermission(record, shell('deploy', { managedApprovalRequired: true }));
    await settle();
    broker.approveWaiting('a');
    expect(broker.pendingApprovals('a')).toHaveLength(1);
    broker.approveAgent('a', broker.pendingApprovals('a')[0].requestId, false);
    expect(await reserved).toMatchObject(REFUSED);
  });

  it('ends the prompts of a stopped agent as refused, and nobody else\'s', async () => {
    const stopped = agent('stopped', { sandbox: sandbox() });
    const other = agent('other', { sandbox: sandbox() });
    const answers = [stopped, other].map(record => [
      broker.requestPermission(record, shell('make')),
      broker.requestPermission(record, outside('/elsewhere')),
      broker.requestUserInput(record, { question: 'Which one?' }),
    ]);
    await settle();
    stopped.aborted = true;
    broker.clearPendingInteractions(stopped);

    const [approval, block, input] = await Promise.all(answers[0]);
    expect(approval).toMatchObject(REFUSED);
    expect(block).toMatchObject(REFUSED);
    expect(input).toEqual({ answer: '', wasFreeform: true });
    expect(sent('agent:sandbox-resolved')).toEqual([expect.objectContaining({ agentId: 'stopped', decision: 'deny' })]);
    const { approvals, sandboxBlocks, userInputs } = broker.listPendingInteractions();
    expect([...approvals, ...sandboxBlocks, ...userInputs].map(prompt => prompt.agentId)).toEqual(['other', 'other', 'other']);
    expect(other.status).toBe('waiting-approval');
  });

  it('takes a prompt down when it was answered in another client, and sends no answer of its own', async () => {
    const record = agent('a');
    const announce = (type: SessionEvent['type'], data: object) => broker.observe(record, { type, data } as SessionEvent);
    const decision = broker.requestPermission(record, shell('make'));
    // The runtime names the request just after it called the handler.
    announce('permission.requested', { requestId: 'runtime-id' });
    await settle();
    expect(broker.pendingApprovals('a')).toMatchObject([{ requestId: 'runtime-id' }]);

    announce('permission.completed', { requestId: 'runtime-id', result: { kind: 'approved' } });
    expect(await decision).toEqual({ kind: 'no-result' });
    expect(sent('agent:approval-resolved')).toMatchObject([{ requestId: 'runtime-id', approved: true }]);
    expect(record.status).toBe('running');
  });

  it('forgets prompts of an agent that goes on without whim, but never answers for the user', async () => {
    const record = agent('cloud', { runLocation: 'cloud' });
    const answered = vi.fn();
    void broker.requestPermission(record, shell('make')).then(answered);
    void broker.requestUserInput(record, { question: 'Which one?' }).then(answered);
    await settle();
    record.aborted = true;
    updateStatus.mockClear();
    broker.abandonPendingInteractions(record);
    await settle();
    expect(answered).not.toHaveBeenCalled();
    expect(broker.snapshotPendingInteractions('cloud')).toEqual([]);
    expect(updateStatus).not.toHaveBeenCalled();
  });
});

describe('the sandbox', () => {
  it('asks before anything leaves it, whatever approves the rest', async () => {
    for (const extra of [{}, { yoloMode: true }]) {
      const record = agent(`a${calls}`, { sandbox: sandbox(), ...extra });
      expect(await broker.requestPermission(record, { ...outside('notes.md'), requestSandboxBypass: undefined } as PermissionRequest))
        .toMatchObject(APPROVED);
      const decision = broker.requestPermission(record, outside('/etc/hosts', { requestSandboxBypassReason: 'It is not in the workspace' }));
      await settle();
      const [block] = broker.listPendingInteractions().sandboxBlocks;
      expect(block).toMatchObject({ kind: 'write', target: '/etc/hosts', intention: 'It is not in the workspace', allowedDecisions: ['allow-once', 'disable', 'deny'] });

      broker.resolveSandboxBlock(record.agentId, block.requestId, 'deny');
      // With a reason the agent carries on. Without one its turn would end here.
      expect(await decision).toMatchObject({ result: { kind: 'reject', feedback: expect.stringContaining('did not allow') } });
    }
  });

  it('adds just the path that was asked for when it is allowed for the session', async () => {
    const grantPathForRequest = vi.fn().mockResolvedValue({ success: true });
    const record = agent('a', { sandbox: sandbox(), session: { rpc: { sandbox: { grantPathForRequest } } } as unknown as AgentRecord['session'] });
    const decision = broker.requestPermission(record, outside('/shared/data', { sandboxPathGrant: { path: '/shared/data', access: 'read' } }));
    await settle();
    const [block] = broker.listPendingInteractions().sandboxBlocks;
    expect(block.allowedDecisions).toContain('allow-for-session');
    broker.resolveSandboxBlock('a', block.requestId, 'allow-for-session');
    // Granting the path also completes the request.
    expect(await decision).toEqual({ kind: 'no-result' });
    expect(grantPathForRequest).toHaveBeenCalledWith({ requestId: block.requestId });
  });

  it('lets everything it held back run once it is turned off', async () => {
    const record = agent('a', { sandbox: sandbox() });
    const decisions = [outside('/one'), outside('/two')].map(request => broker.requestPermission(record, request));
    await settle();
    broker.releaseSandboxBlocks('a');
    expect(await Promise.all(decisions)).toMatchObject([APPROVED, APPROVED]);
    expect(sent('agent:sandbox-resolved').map(({ decision }) => decision)).toEqual(['disable', 'disable']);
    expect(record.status).toBe('running');
  });
});

describe('agents acting on other workers', () => {
  const approve = (request_id: string) => control('approve_whim_agent', { agent_id: 'worker', request_id });
  const isAsked = async (record: AgentRecord, request: PermissionRequest) => {
    const before = broker.pendingApprovals(record.agentId).length;
    void broker.requestPermission(record, request);
    await settle();
    return broker.pendingApprovals(record.agentId).length > before;
  };

  it('always leaves it to the user, even with automatic approval', async () => {
    const record = agent('a', { yoloMode: true });
    expect(await isAsked(record, control('set_yolo_whim_agent', { agent_id: 'worker', enabled: true }))).toBe(true);
    expect(await isAsked(record, control('send_whim_worker_message', { agent_id: 'worker', message: 'go on' }))).toBe(true);
    broker.approveWaiting('a');
    expect(broker.pendingApprovals('a')).toHaveLength(2);
  });

  it('lets the agent steered from GitHub message workers and approve what is ordinary, while it is steered', async () => {
    const supervisor = agent('supervisor', { appRemoteSupervisor: true, remote: { enabled: true, remoteSteerable: true } });
    const worker = agent('worker', { sandbox: sandbox() });
    void broker.requestPermission(worker, shell('make'));
    void broker.requestPermission(worker, shell('deploy', { managedApprovalRequired: true }));
    void broker.requestPermission(worker, outside('/etc/hosts'));
    await settle();
    const [ordinary, reserved] = broker.pendingApprovals('worker');
    const [block] = broker.listPendingInteractions().sandboxBlocks;

    expect(await isAsked(supervisor, approve(ordinary.requestId))).toBe(false);
    expect(await isAsked(supervisor, control('send_whim_worker_message', { agent_id: 'worker', message: 'go on' }))).toBe(false);
    expect(await isAsked(supervisor, approve(reserved.requestId))).toBe(true);
    expect(await isAsked(supervisor, approve(block.requestId))).toBe(true);
    expect(await isAsked(supervisor, control('set_yolo_whim_agent', { agent_id: 'worker', enabled: true }))).toBe(true);
    supervisor.remote = { enabled: false, remoteSteerable: false };
    expect(await isAsked(supervisor, approve(ordinary.requestId))).toBe(true);
  });
});

it('never waits for an answer during a scheduled run, and remembers what it could not do', async () => {
  const root = path.resolve('/workspace');
  const run = (): UnattendedRun => ({
    workspaceRoot: root, openedRoot: root, workingDir: path.join(root, 'digest'), spaceId: 'space-1', blockedReasons: new Set(),
    invocation: { scheduleId: 's', runId: 'r', scheduledAt: '2026-09-07T16:00:00.000Z', timeZone: 'UTC', readOnlyServers: ['chat'], output: 'legacy' },
  });
  const record = agent('a', { scheduledOccurrence: run(), sandbox: sandbox() });
  expect(await broker.requestPermission(record, {
    kind: 'mcp', serverName: 'chat', toolName: 'search', toolTitle: 'Search', readOnly: true, toolCallId: 'a',
  } as PermissionRequest)).toMatchObject(APPROVED);
  expect(await broker.requestPermission(record, shell('make'))).toMatchObject({ result: { kind: 'reject', feedback: expect.any(String) } });
  expect(await broker.requestPermission(record, outside('/etc/hosts'))).toMatchObject(REFUSED);
  expect((await broker.requestUserInput(record, { question: 'Which channel?' })).answer).toContain('Nobody is available');
  expect(await broker.requestElicitation(record, { sessionId: 's', message: 'Sign in to chat' })).toEqual({ action: 'cancel' });
  expect(record.scheduledOccurrence?.blockedReasons.size).toBe(4);

  // Automatic approval answers for the user, but still not for leaving the sandbox.
  const trusted = agent('b', { scheduledOccurrence: run(), sandbox: sandbox(), yoloMode: true });
  expect(await broker.requestPermission(trusted, shell('make'))).toMatchObject(APPROVED);
  expect(await broker.requestPermission(trusted, outside('/etc/hosts'))).toMatchObject(REFUSED);

  expect(notify).not.toHaveBeenCalled();
});

describe('questions and forms', () => {
  it('passes on the answer, or nothing once the runtime has stopped waiting', async () => {
    const record = agent('a');
    const answer = broker.requestUserInput(record, { requestId: 'q1', question: 'Which one?', choices: ['a', 'b'], allowFreeform: false });
    const controller = new AbortController();
    const cancelled = broker.requestUserInput(record, { requestId: 'q2', question: 'And now?', signal: controller.signal });
    await settle();
    expect(broker.snapshotPendingInteractions('a')).toMatchObject([
      { kind: 'user_input', requestId: 'q1', question: 'Which one?', choices: ['a', 'b'], allowFreeform: false },
      { kind: 'user_input', requestId: 'q2' },
    ]);
    broker.respondToUserInput('a', 'q1', 'b', false);
    expect(await answer).toEqual({ answer: 'b', wasFreeform: false });
    expect(record.status).toBe('waiting-approval');
    controller.abort();
    expect(await cancelled).toEqual({ answer: '', wasFreeform: true });
    expect(record.status).toBe('running');
  });

  it('shows the page a form asks to open, under the id the runtime gave the request', async () => {
    const record = agent('a');
    const context: ElicitationContext = { sessionId: 's', message: 'Sign in', mode: 'url', url: 'https://example.com/login' };
    const answer = broker.requestElicitation(record, context);
    broker.observe(record, { type: 'elicitation.requested', data: { requestId: 'runtime-id' } } as SessionEvent);
    await settle();
    expect(broker.listPendingInteractions().elicitations).toMatchObject([{ requestId: 'runtime-id', mode: 'url', url: 'https://example.com/login' }]);
    broker.respondToElicitation('a', 'runtime-id', 'accept', { token: 'x' });
    expect(await answer).toMatchObject({ action: 'accept', content: { token: 'x' } });
  });

  it('returns an agent that was not at work to what it was', async () => {
    // A sub-agent can still ask something after its parent has finished.
    const record = agent('a', { status: 'completed', summary: 'Completed' });
    const answer = broker.requestUserInput(record, { requestId: 'q', question: 'Which one?' });
    await settle();
    expect(record.status).toBe('waiting-approval');
    broker.respondToUserInput('a', 'q', 'b', true);
    await answer;
    expect(record.status).toBe('completed');
    expect(updateStatus).toHaveBeenLastCalledWith(record);
  });
});
