import * as crypto from 'crypto';
import {
  createAttributedResult,
  type AttributedPermissionResult,
  type ElicitationContext,
  type ElicitationHandlerResult,
  type PermissionDecisionContext,
  type PermissionRequest,
  type PermissionRequestResult,
  type SessionEvent,
} from '@microsoft/copilot-sdk';
import type { ChatEvent, SandboxBlock, SandboxDecision } from '../../shared/chat-types';
import type { AgentPendingInteractions } from '../../shared/ipc-contract';
import type { PendingCanvasInteraction } from '../../shared/types';
import { permissionDetail, permissionPath, wasApproved } from '../permission-detail';
import { markScheduledInteractionBlocked, scheduledPermissionDecision, type UnattendedRun } from '../services/scheduled-result';
import { workerControlTool } from '../tools/worker-control';
import type { AgentNotifier } from './agent-notifier';
import type { AgentPersistence } from './agent-persistence';
import type { AgentRecord } from './agent-registry';
import { sandboxBlock } from './sandbox-launch';

/**
 * The agent-facing canvas tools.  Named explicitly rather than pattern-matched
 * so a future tool with "canvas" in its name is not silently auto-approved.
 */
const CANVAS_TOOL_NAMES = new Set(['list_canvas_capabilities', 'open_canvas', 'invoke_canvas_action']);

type PromptList = keyof AgentPendingInteractions;
type Announcement<L extends PromptList> = AgentPendingInteractions[L][number];
type Decision = PermissionRequestResult | AttributedPermissionResult;

interface Answers {
  approvals: { approved: boolean };
  userInputs: { answer: string; wasFreeform: boolean };
  elicitations: Pick<ElicitationHandlerResult, 'action' | 'content'>;
  sandboxBlocks: { decision: SandboxDecision };
}

/** How a prompt ends when nobody answers it. */
const REFUSED: Answers = {
  approvals: { approved: false },
  userInputs: { answer: '', wasFreeform: true },
  elicitations: { action: 'cancel' },
  sandboxBlocks: { decision: 'deny' },
};

const EVENTS = {
  approvals: { asked: ['agent:approval-needed', 'approval.needed'], answered: ['agent:approval-resolved', 'approval.resolved'] },
  userInputs: { asked: ['agent:user-input-requested', 'user_input.requested'], answered: ['agent:user-input-resolved', 'user_input.resolved'] },
  elicitations: { asked: ['agent:elicitation-requested', 'elicitation.requested'], answered: ['agent:elicitation-resolved', 'elicitation.resolved'] },
  sandboxBlocks: { asked: ['agent:sandbox-blocked', 'sandbox.blocked'], answered: ['agent:sandbox-resolved', 'sandbox.resolved'] },
} as const;

/** `elsewhere`: settled without whim, so there is nothing left to reply to. */
interface Outcome<L extends PromptList> { answer: Answers[L]; by: 'user' | 'whim' | 'elsewhere' }

interface OpenPrompt<L extends PromptList = PromptList> {
  list: L;
  announcement: Announcement<L>;
  record: AgentRecord;
  /** No setting may answer this for the user. */
  userOnly: boolean;
  resolve(outcome: Outcome<L>): void;
  reject(error: unknown): void;
}

// The runtime saves who decided, so a transcript can show the prompts a person
// answered and leave out what whim allowed on its own.
const BY_USER: PermissionDecisionContext = {
  source: 'human_response', responseCapability: 'interactive', surface: 'sdk', outcome: 'prompted_user',
};
const byWhim = (approved: boolean): PermissionDecisionContext => ({
  source: 'host_policy', surface: 'sdk', outcome: approved ? 'auto_approved' : 'autopilot_denied',
});

/** A refusal ends the agent's turn, so the user can say what to do instead. With `feedback` the agent carries on. */
function decision(approved: boolean, by: Outcome<PromptList>['by'] = 'whim', feedback?: string): Decision {
  if (by === 'elsewhere') return { kind: 'no-result' };
  return createAttributedResult(
    approved ? { kind: 'approve-once' } : { kind: 'reject', feedback }, by === 'user' ? BY_USER : byWhim(approved));
}

/** The scheduled run this agent is doing, while nobody is there to answer its prompts. */
function unattendedRun(record: AgentRecord): UnattendedRun | undefined {
  return record.scheduledResult ?? record.scheduledOccurrence;
}

/** Whether a request is for the tools that file the report this run was started to make. */
function filesItsReport(record: AgentRecord, request: PermissionRequest): boolean {
  return record.autoApproveCanvasTools === true && request.kind === 'custom-tool' && CANVAS_TOOL_NAMES.has(request.toolName);
}

const callKey = (request: PermissionRequest) => `${request.toolCallId} ${request.kind} ${permissionDetail(request)}`;

/** Decides what agents may do, and holds every question that is waiting for the user. */
export class InteractionBroker {
  private open = new Map<string, OpenPrompt>();
  /** Handler calls waiting to learn the id the runtime gave their request. */
  private claims: Array<{ record: AgentRecord; type: SessionEvent['type']; requestId?: string }> = [];
  /** Calls the user approved. The runtime can ask twice about the same one. */
  private approvedCalls = new WeakMap<AgentRecord, Set<string>>();

  constructor(
    private notifier: AgentNotifier,
    private persistence: AgentPersistence,
  ) {}

  /**
   * `described` replaces the runtime's own words where whim can put them better.
   * `requestId` is only given for a request that was made before whim followed
   * the session.
   */
  async requestPermission(
    record: AgentRecord,
    request: PermissionRequest,
    { described, requestId: knownId }: { described?: { intention: string; detail?: string }; requestId?: string } = {},
  ): Promise<Decision> {
    if (record.aborted) return { kind: 'reject' };
    const block = sandboxBlock(record.sandbox, request);
    const ruling = block ? 'ask' : this.rule(record, request);
    // Nobody can be asked during a scheduled run, so its fixed rules settle
    // everything its agent is not trusted to do by itself.
    const unattended = unattendedRun(record);
    if (unattended && !(ruling === 'allow' && (record.yoloMode || filesItsReport(record, request)))) {
      const result = scheduledPermissionDecision(unattended, request);
      return createAttributedResult(result, byWhim(result.kind === 'approve-once'));
    }
    if (block) return this.askSandbox(record, request, block);
    if (ruling === 'allow') return decision(true);

    const requestId = knownId ?? await this.requestId(record, 'permission.requested', request.toolCallId);
    const { answer: { approved }, by } = await this.ask(record, 'approvals', {
      requestId,
      permissionKind: request.kind,
      intention: 'intention' in request ? request.intention : undefined,
      path: permissionPath(request),
      detail: permissionDetail(request),
      ...described,
    }, ruling === 'user-only');
    if (approved && request.toolCallId) {
      const calls = this.approvedCalls.get(record) ?? new Set();
      this.approvedCalls.set(record, calls.add(callKey(request)));
    } else if (!approved && by === 'user') {
      record.refused = true;
    }
    return decision(approved, by);
  }

  /** Whether a request that stays inside the sandbox, if there is one, may run without asking. */
  private rule(record: AgentRecord, request: PermissionRequest): 'allow' | 'ask' | 'user-only' {
    if (request.managedApprovalRequired) return 'user-only';
    const control = workerControlTool(request);
    if (control) return this.mayDelegate(record, control, request) ? 'allow' : 'user-only';
    if (record.yoloMode || request.kind === 'read') return 'allow';
    if (record.sandbox?.state === 'on' && (
      request.kind === 'write' || request.kind === 'url'
      || (request.kind === 'mcp' && record.sandbox.allowedServers.has(request.serverName))
      || record.sandbox.policy.enforcementMode === 'mxc-only'
    )) return 'allow';
    if (filesItsReport(record, request)) return 'allow';
    return this.approvedCalls.get(record)?.has(callKey(request)) ? 'allow' : 'ask';
  }

  /**
   * The user steers the remote-control supervisor from GitHub, where whim cannot
   * ask, so it may message workers and answer their ordinary requests. It may
   * not settle what only the user decides, directly or through another worker.
   */
  private mayDelegate(record: AgentRecord, control: string, request: PermissionRequest): boolean {
    if (!record.appRemoteSupervisor || !record.remote?.enabled) return false;
    if (control === 'send_whim_worker_message') return true;
    if (control !== 'approve_whim_agent' || request.kind !== 'custom-tool') return false;
    const { agent_id = '', request_id = '' } = (request.args ?? {}) as { agent_id?: string; request_id?: string };
    const prompt = this.find(agent_id, request_id);
    return prompt?.list === 'approvals' && !prompt.userOnly;
  }

  private async askSandbox(record: AgentRecord, request: PermissionRequest, block: SandboxBlock): Promise<Decision> {
    const requestId = await this.requestId(record, 'permission.requested', request.toolCallId);
    const { answer, by } = await this.ask(record, 'sandboxBlocks', {
      requestId, ...block,
      ...(record.personaHandle ? { personaHandle: record.personaHandle } : {}),
    });
    if (answer.decision === 'allow-for-session') {
      if (request.kind === 'mcp') {
        record.sandbox?.allowedServers.add(request.serverName);
      } else {
        // Adds the path to the sandbox with just the access that was asked for,
        // and completes this request.
        const granted = await record.session?.rpc.sandbox.grantPathForRequest({ requestId }).catch((error: unknown) => {
          console.warn(`[interactions] Could not add a path to the sandbox of ${record.agentId}:`, error);
          return undefined;
        });
        if (granted?.success) return { kind: 'no-result' };
      }
    }
    return decision(answer.decision !== 'deny', by, 'The user did not allow this. Carry on without it, or say why you need it.');
  }

  /** `signal` aborts when the runtime stops waiting for the answer. */
  async requestUserInput(
    record: AgentRecord,
    request: { question: string; choices?: string[]; allowFreeform?: boolean; requestId?: string; signal?: AbortSignal },
  ): Promise<Answers['userInputs']> {
    const { question, choices, allowFreeform, requestId = crypto.randomUUID(), signal } = request;
    const unattended = unattendedRun(record);
    if (unattended) {
      markScheduledInteractionBlocked(unattended, `The agent had a question: ${question}`);
      return { answer: 'Nobody is available to answer. Continue with what you know, and say what is missing.', wasFreeform: true };
    }
    signal?.addEventListener('abort', () => {
      const prompt = this.find(record.agentId, requestId);
      if (prompt) this.settle(prompt, REFUSED.userInputs, 'elsewhere');
    }, { once: true });
    return (await this.ask(record, 'userInputs', { requestId, question, choices, allowFreeform })).answer;
  }

  async requestElicitation(record: AgentRecord, context: ElicitationContext): Promise<ElicitationHandlerResult> {
    const unattended = unattendedRun(record);
    if (unattended) {
      markScheduledInteractionBlocked(unattended, `A source needs you to connect or answer something: ${context.message}`);
      return { action: 'cancel' };
    }
    const requestId = await this.requestId(record, 'elicitation.requested');
    const { answer } = await this.ask(record, 'elicitations', {
      requestId,
      message: context.message,
      requestedSchema: context.requestedSchema,
      mode: context.mode,
      url: context.url,
      elicitationSource: context.elicitationSource,
    });
    return createAttributedResult(answer, BY_USER);
  }

  /** Follow the runtime's own record of a prompt: the id it gets, and an answer given in another client. */
  observe(record: AgentRecord, event: SessionEvent): void {
    switch (event.type) {
      case 'permission.requested':
      case 'elicitation.requested': {
        const claim = this.claims.find(entry => entry.record === record && entry.type === event.type && !entry.requestId);
        if (claim) claim.requestId = event.data.requestId;
        break;
      }
      case 'permission.completed': {
        const approved = wasApproved(event.data.result.kind);
        const prompt = this.find(record.agentId, event.data.requestId);
        if (prompt?.list === 'approvals') this.settle(prompt, { approved }, 'elsewhere');
        if (prompt?.list === 'sandboxBlocks') this.settle(prompt, { decision: approved ? 'allow-once' : 'deny' }, 'elsewhere');
        break;
      }
      case 'elicitation.completed': {
        const prompt = this.find(record.agentId, event.data.requestId);
        if (prompt) this.settle(prompt, {
          action: event.data.action ?? 'cancel',
          content: event.data.content as Answers['elicitations']['content'],
        }, 'elsewhere');
        break;
      }
    }
  }

  approveAgent(agentId: string, requestId: string, approved: boolean): void {
    this.answer('approvals', agentId, requestId, { approved });
  }

  /** One agent approves another's request. Whether it may has been settled by then: see `rule`. */
  approveForAgent(agentId: string, requestId: string): void {
    this.answer('approvals', agentId, requestId, { approved: true }, 'whim');
  }

  respondToUserInput(agentId: string, requestId: string, answer: string, wasFreeform: boolean): void {
    this.answer('userInputs', agentId, requestId, { answer, wasFreeform });
  }

  respondToElicitation(
    agentId: string, requestId: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, unknown>,
  ): void {
    this.answer('elicitations', agentId, requestId, { action, content: content as ElicitationHandlerResult['content'] });
  }

  resolveSandboxBlock(agentId: string, requestId: string, decision: Exclude<SandboxDecision, 'disable'>): void {
    this.answer('sandboxBlocks', agentId, requestId, { decision });
  }

  /** The sandbox is off: whatever it was holding back may run. */
  releaseSandboxBlocks(agentId: string): void {
    for (const prompt of this.openPrompts(agentId, 'sandboxBlocks')) this.settle(prompt, { decision: 'disable' });
  }

  /** Automatic approval was turned on: it also covers what is already waiting, except what only the user may decide. */
  approveWaiting(agentId: string): void {
    for (const prompt of this.openPrompts(agentId, 'approvals')) {
      if (!prompt.userOnly) this.settle(prompt, { approved: true }, 'whim');
    }
  }

  /** End an agent's open prompts as refused, because it was stopped or deleted. */
  clearPendingInteractions(record: AgentRecord): void {
    this.approvedCalls.delete(record);
    for (const prompt of this.openPrompts(record.agentId)) this.settle(prompt, REFUSED[prompt.list]);
  }

  /** Take down prompts the agent no longer waits for, because its turn is over. */
  expirePendingInteractions(record: AgentRecord): void {
    for (const prompt of this.openPrompts(record.agentId)) this.settle(prompt, REFUSED[prompt.list], 'elsewhere');
  }

  /** Stop showing an agent's prompts without answering them, because it goes on waiting without whim. */
  abandonPendingInteractions(record: AgentRecord): void {
    for (const prompt of this.openPrompts(record.agentId)) this.close(prompt, REFUSED[prompt.list]);
  }

  /** Approvals an agent is waiting for, oldest first. */
  pendingApprovals(agentId: string): Array<Announcement<'approvals'>> {
    return this.openPrompts(agentId, 'approvals').map(prompt => prompt.announcement);
  }

  /** Every prompt still waiting for the user, across all agents. */
  listPendingInteractions(): AgentPendingInteractions {
    const list = <L extends PromptList>(name: L) => [...this.open.values()]
      .filter(prompt => prompt.list === name)
      .map(prompt => prompt.announcement) as AgentPendingInteractions[L];
    return {
      approvals: list('approvals'), userInputs: list('userInputs'),
      elicitations: list('elicitations'), sandboxBlocks: list('sandboxBlocks'),
    };
  }

  /** The prompts one agent is waiting for, for a canvas that opens after they were raised. */
  snapshotPendingInteractions(agentId: string): PendingCanvasInteraction[] {
    return [
      ...this.pendingApprovals(agentId).map(approval => ({ kind: 'approval' as const, ...approval })),
      ...this.openPrompts(agentId, 'userInputs').map(prompt => ({ kind: 'user_input' as const, ...prompt.announcement })),
      ...this.openPrompts(agentId, 'elicitations').map(prompt => ({ kind: 'elicitation' as const, ...prompt.announcement })),
      ...this.openPrompts(agentId, 'sandboxBlocks').map(({ announcement: { kind: blockKind, ...block } }) => (
        { kind: 'sandbox_block' as const, blockKind, ...block })),
    ];
  }

  /** The runtime calls a handler just before it announces the request, so the id arrives a moment later. */
  private async requestId(record: AgentRecord, type: SessionEvent['type'], toolCallId?: string): Promise<string> {
    const claim: InteractionBroker['claims'][number] = { record, type };
    this.claims.push(claim);
    await Promise.resolve();
    this.claims.splice(this.claims.indexOf(claim), 1);
    return claim.requestId ?? toolCallId ?? crypto.randomUUID();
  }

  private async ask<L extends PromptList>(
    record: AgentRecord,
    list: L,
    details: Omit<Announcement<L>, 'agentId' | 'spaceId' | 'threadId'> & { requestId: string },
    userOnly = false,
  ): Promise<Outcome<L>> {
    const announcement = {
      agentId: record.agentId, ...details, spaceId: record.spaceId, threadId: record.commentContext?.threadId,
    } as unknown as Announcement<L>;
    const key = this.key(record.agentId, details.requestId);
    const outcome = new Promise<Outcome<L>>((resolve, reject) => {
      this.open.set(key, { list, announcement, record, userOnly, resolve, reject } as unknown as OpenPrompt);
    });
    try {
      await this.refreshStatus(record);
    } catch (error) {
      this.open.delete(key);
      throw error;
    }
    // The agent may have been stopped while its new status was being saved.
    if (this.open.has(key)) {
      this.announce(record, EVENTS[list].asked, announcement);
      this.showNotification(list, announcement);
    }
    return outcome;
  }

  private settle<L extends PromptList>(prompt: OpenPrompt, answer: Answers[L], by: Outcome<L>['by'] = 'user'): void {
    this.close(prompt, answer);
    this.refreshStatus(prompt.record).then(() => prompt.resolve({ answer, by } as never), prompt.reject);
  }

  private close({ list, record, announcement }: OpenPrompt, answer: Answers[PromptList]): void {
    const { agentId, requestId, spaceId, threadId } = announcement;
    this.open.delete(this.key(agentId, requestId));
    this.announce(record, EVENTS[list].answered, { agentId, requestId, ...answer, spaceId, threadId });
  }

  private answer<L extends PromptList>(
    list: L, agentId: string, requestId: string, answer: Answers[L], by?: Outcome<L>['by'],
  ): void {
    const prompt = this.find(agentId, requestId);
    if (prompt?.list === list) this.settle(prompt, answer, by);
    else console.warn(`[interactions] Agent ${agentId} is not waiting for an answer to ${requestId}`);
  }

  /** An agent is waiting while it has open prompts. Afterwards it is back to what it was doing. */
  private async refreshStatus(record: AgentRecord): Promise<void> {
    if (record.aborted) return;
    const waiting = this.openPrompts(record.agentId).length > 0;
    if (waiting === (record.status === 'waiting-approval')) return;
    if (waiting) record.resumeStatus = record.status;
    record.status = waiting ? 'waiting-approval' : record.resumeStatus ?? 'running';
    await this.persistence.updateStatus(record);
    this.notifier.notifyRenderer('agent:status-changed', {
      agentId: record.agentId, status: record.status, summary: record.summary,
      spaceId: record.spaceId, threadId: record.commentContext?.threadId,
    });
  }

  private announce(record: AgentRecord, [channel, type]: typeof EVENTS[PromptList]['asked' | 'answered'], payload: object): void {
    this.notifier.notifyRenderer(channel, payload as never);
    this.notifier.notifyRenderer(`chat:event:${record.agentId}`, { ...payload, type } as ChatEvent);
  }

  private showNotification(list: PromptList, announcement: Announcement<PromptList>): void {
    const { agentId, requestId } = announcement;
    switch (list) {
      case 'approvals':
        this.notifier.showApprovalNotification({
          ...announcement as Announcement<'approvals'>,
          onApprove: () => this.approveAgent(agentId, requestId, true),
          onDeny: () => this.approveAgent(agentId, requestId, false),
        });
        break;
      case 'userInputs':
        this.notifier.showUserInputNotification(announcement as Announcement<'userInputs'>);
        break;
      case 'elicitations':
        this.notifier.showElicitationNotification(announcement as Announcement<'elicitations'>);
        break;
      case 'sandboxBlocks':
        this.notifier.showSandboxBlockNotification({
          ...announcement as Announcement<'sandboxBlocks'>,
          onAllowOnce: () => this.resolveSandboxBlock(agentId, requestId, 'allow-once'),
        });
        break;
    }
  }

  private key(agentId: string, requestId: string): string {
    return `${agentId}/${requestId}`;
  }

  private find(agentId: string, requestId: string): OpenPrompt | undefined {
    return this.open.get(this.key(agentId, requestId));
  }

  private openPrompts<L extends PromptList>(agentId: string, list?: L): Array<OpenPrompt<L>> {
    return [...this.open.values()].filter(prompt =>
      prompt.record.agentId === agentId && (!list || prompt.list === list)) as unknown as Array<OpenPrompt<L>>;
  }
}
