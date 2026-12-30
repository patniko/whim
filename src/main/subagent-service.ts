/**
 * SubagentTracker — main-process service that tracks all sub-agent state.
 * Single source of truth; renderer fetches details via IPC.
 * Saves it to the database so it survives app restart, except for agents that
 * are never saved.
 */
import type { SubagentInfo, SubagentToolCall, SubagentTurn } from '../shared/subagent-types';
import {
  isInitialized,
  createSubagentRecord,
  updateSubagentRecord,
  createSubagentToolCall,
  updateSubagentToolCall,
  listSubagentRecords,
  listSubagentToolCalls,
} from './storage';

/** Max completed turns to retain per agent (prevents unbounded memory) */
const MAX_TURNS_PER_AGENT = 50;
/** Max streaming content length before truncation */
const MAX_STREAMING_CONTENT = 100_000;
/** Max tool calls to retain per agent */
const MAX_TOOL_CALLS_PER_AGENT = 200;

type ChangeListener = (parentAgentId: string) => void;

export class SubagentTracker {
  /** parentAgentId → agentId → SubagentInfo */
  private agents = new Map<string, Map<string, SubagentInfo>>();
  /** Sub-agents of ephemeral agents, which must leave nothing behind. */
  private unsaved = new WeakSet<SubagentInfo>();

  private changeListeners: ChangeListener[] = [];
  private throttleTimers = new Map<SubagentInfo, ReturnType<typeof setTimeout>>();

  onChange(listener: ChangeListener): () => void {
    this.changeListeners.push(listener);
    return () => {
      this.changeListeners = this.changeListeners.filter((l) => l !== listener);
    };
  }

  private notifyChange(agent: SubagentInfo): void {
    // At most one notification per sub-agent every 500ms
    if (this.throttleTimers.has(agent)) return;
    this.throttleTimers.set(
      agent,
      setTimeout(() => {
        this.throttleTimers.delete(agent);
        for (const listener of this.changeListeners) listener(agent.parentAgentId);
      }, 500),
    );
  }

  private ensureParent(parentAgentId: string): Map<string, SubagentInfo> {
    if (!this.agents.has(parentAgentId)) {
      this.agents.set(parentAgentId, new Map());
    }
    return this.agents.get(parentAgentId)!;
  }

  // --- Lifecycle events ---

  async trackStarted(parentAgentId: string, data: {
    agentId: string;
    toolCallId: string;
    agentName: string;
    agentDisplayName: string;
    agentDescription: string;
    model?: string;
    ephemeral?: boolean;
  }): Promise<void> {
    const info: SubagentInfo = {
      agentId: data.agentId,
      parentAgentId,
      toolCallId: data.toolCallId,
      name: data.agentName,
      displayName: data.agentDisplayName,
      description: data.agentDescription,
      agentType: data.agentName,
      model: data.model,
      status: 'running',
      startedAt: Date.now(),
      progress: {
        toolCallsCompleted: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
      },
      streamingContent: '',
      turns: [],
      toolCalls: [],
    };

    this.ensureParent(parentAgentId).set(data.agentId, info);
    if (data.ephemeral) this.unsaved.add(info);
    (await this.persistCreated(info));
    this.notifyChange(info);
  }

  async trackFinished(parentAgentId: string, data: {
    agentId: string;
    status: 'completed' | 'failed' | 'cancelled';
    error?: string;
    durationMs?: number;
    model?: string;
    totalTokens?: number;
    totalToolCalls?: number;
  }): Promise<void> {
    const agent = this.getSubagent(parentAgentId, data.agentId);
    if (!agent) return;
    this.finalizeTurn(agent);
    // A call that never reported back was cut off.
    for (const call of agent.toolCalls) call.completed = true;
    agent.status = data.status;
    agent.completedAt = Date.now();
    agent.durationMs = data.durationMs ?? (Date.now() - agent.startedAt);
    agent.error = data.error;
    if (data.model) agent.model = data.model;
    if (data.totalTokens != null) agent.totalTokens = data.totalTokens;
    if (data.totalToolCalls != null) agent.totalToolCalls = data.totalToolCalls;
    (await this.persistState(agent));
    this.notifyChange(agent);
  }

  /** An agent was stopped or its session closed, which also ends the sub-agents it started. */
  async trackParentEnded(parentAgentId: string): Promise<void> {
    for (const agent of this.agents.get(parentAgentId)?.values() ?? []) {
      if (agent.status === 'running') {
        await this.trackFinished(parentAgentId, { agentId: agent.agentId, status: 'cancelled' });
      } else if (agent.status === 'idle') {
        agent.status = 'completed';
        await this.persistState(agent);
        this.notifyChange(agent);
      }
    }
  }

  // --- Streaming / progress events (tagged with agentId) ---

  trackStreamingDelta(parentAgentId: string, agentId: string, delta: string): void {
    const agent = this.getSubagent(parentAgentId, agentId);
    if (!agent) return;
    if (agent.streamingContent.length < MAX_STREAMING_CONTENT) {
      agent.streamingContent += delta;
    }
    this.notifyChange(agent);
  }

  trackIntent(parentAgentId: string, agentId: string, intent: string): void {
    const agent = this.getSubagent(parentAgentId, agentId);
    if (!agent) return;
    agent.progress.currentIntent = intent;
    this.notifyChange(agent);
  }

  /** A message to the sub-agent. The first one is its task; later ones put it back to work. */
  trackInbound(parentAgentId: string, agentId: string, content: string): void {
    const agent = this.getSubagent(parentAgentId, agentId);
    if (!agent) return;
    this.finalizeTurn(agent);
    this.pushTurn(agent, { response: '', inboundMessage: { content } });
    agent.status = 'running';
    this.notifyChange(agent);
  }

  /** A complete reply. Without tool calls to follow it ends the turn, and the sub-agent waits for more. */
  async trackMessage(parentAgentId: string, agentId: string, content: string, final: boolean): Promise<void> {
    const agent = this.getSubagent(parentAgentId, agentId);
    if (!agent) return;
    agent.streamingContent = '';
    if (content) this.pushTurn(agent, { response: content });
    // The first task ends with an event of its own, which also carries the totals.
    if (final && agent.completedAt) {
      agent.status = 'idle';
      await this.persistState(agent);
    }
    this.notifyChange(agent);
  }

  async trackToolStart(parentAgentId: string, agentId: string, data: {
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
  }): Promise<void> {
    const agent = this.getSubagent(parentAgentId, agentId);
    if (!agent) return;
    if (agent.toolCalls.length >= MAX_TOOL_CALLS_PER_AGENT) {
      agent.toolCalls.shift();
    }
    agent.toolCalls.push({
      toolCallId: data.toolCallId,
      toolName: data.toolName,
      args: data.args,
      completed: false,
      startedAt: Date.now(),
    });
    (await this.persistToolStart(agent, data));
    this.notifyChange(agent);
  }

  async trackToolComplete(parentAgentId: string, agentId: string, data: {
    toolCallId: string;
    success: boolean;
    result?: string;
    error?: string;
  }): Promise<void> {
    const agent = this.getSubagent(parentAgentId, agentId);
    if (!agent) return;
    const tc = agent.toolCalls.find((t) => t.toolCallId === data.toolCallId);
    if (tc) {
      tc.completed = true;
      tc.success = data.success;
      tc.result = data.result;
      tc.error = data.error;
      tc.completedAt = Date.now();
    }
    agent.totalToolCalls = ++agent.progress.toolCallsCompleted;
    (await this.persistToolComplete(agent, data));
    this.notifyChange(agent);
  }

  trackUsage(parentAgentId: string, agentId: string, inputTokens: number, outputTokens: number, model?: string): void {
    const agent = this.getSubagent(parentAgentId, agentId);
    if (!agent) return;
    agent.progress.totalInputTokens += inputTokens;
    agent.progress.totalOutputTokens += outputTokens;
    agent.totalTokens = agent.progress.totalInputTokens + agent.progress.totalOutputTokens;
    if (model) agent.model = agent.progress.resolvedModel = model;
    this.notifyChange(agent);
  }

  // --- Queries ---

  /** A sub-agent with everything it did, also from before a restart. */
  async readSubagent(parentAgentId: string, agentId: string): Promise<SubagentInfo | null> {
    return this.getSubagent(parentAgentId, agentId)
      ?? (await this.loadPersistedSubagents(parentAgentId)).find(agent => agent.agentId === agentId)
      ?? null;
  }

  getSubagent(parentAgentId: string, agentId: string): SubagentInfo | undefined {
    return this.agents.get(parentAgentId)?.get(agentId);
  }

  /** Forget the sub-agents of an agent whose session is gone. Saved ones can still be read. */
  clearParent(parentAgentId: string): void {
    for (const agent of this.agents.get(parentAgentId)?.values() ?? []) {
      clearTimeout(this.throttleTimers.get(agent));
      this.throttleTimers.delete(agent);
    }
    this.agents.delete(parentAgentId);
  }

  // --- Internals ---

  /** Keep text that was streamed but never followed by a complete message. */
  private finalizeTurn(agent: SubagentInfo): void {
    if (agent.streamingContent) this.pushTurn(agent, { response: agent.streamingContent });
    agent.streamingContent = '';
  }

  private pushTurn(agent: SubagentInfo, turn: Pick<SubagentTurn, 'response' | 'inboundMessage'>): void {
    const turnIndex = (agent.turns[agent.turns.length - 1]?.turnIndex ?? -1) + 1;
    if (agent.turns.length >= MAX_TURNS_PER_AGENT) agent.turns.shift();
    agent.turns.push({ turnIndex, ...turn, timestamp: Date.now() });
  }

  // --- DB persistence helpers ---

  private async persistCreated(agent: SubagentInfo): Promise<void> {
    if (!isInitialized() || this.unsaved.has(agent)) return;
    try {
      (await createSubagentRecord({
        id: agent.agentId,
        parent_agent_id: agent.parentAgentId,
        tool_call_id: agent.toolCallId,
        agent_name: agent.name,
        display_name: agent.displayName,
        description: agent.description,
        agent_type: agent.agentType,
        status: agent.status,
        started_at: agent.startedAt,
        completed_at: null,
        duration_ms: null,
        model: agent.model ?? null,
        total_tokens: null,
        total_tool_calls: null,
        error: null,
        streaming_content: '',
        turns_json: '[]',
        progress_json: JSON.stringify(agent.progress),
      }));
    } catch { /* non-fatal */ }
  }

  private async persistState(agent: SubagentInfo): Promise<void> {
    if (!isInitialized() || this.unsaved.has(agent)) return;
    try {
      (await updateSubagentRecord(agent.agentId, {
        status: agent.status,
        completed_at: agent.completedAt ?? null,
        duration_ms: agent.durationMs ?? null,
        model: agent.model ?? null,
        total_tokens: agent.totalTokens ?? null,
        total_tool_calls: agent.totalToolCalls ?? null,
        error: agent.error ?? null,
        streaming_content: agent.streamingContent,
        turns_json: JSON.stringify(agent.turns),
        progress_json: JSON.stringify(agent.progress),
      }));
    } catch { /* non-fatal */ }
  }

  private async persistToolStart(agent: SubagentInfo, data: { toolCallId: string; toolName: string; args: Record<string, unknown> }): Promise<void> {
    if (!isInitialized() || this.unsaved.has(agent)) return;
    try {
      (await createSubagentToolCall({
        subagent_id: agent.agentId,
        parent_agent_id: agent.parentAgentId,
        tool_call_id: data.toolCallId,
        tool_name: data.toolName,
        arguments_json: JSON.stringify(data.args),
        result: null,
        success: 1,
        error: null,
        started_at: Date.now(),
        completed_at: null,
      }));
    } catch { /* non-fatal */ }
  }

  private async persistToolComplete(agent: SubagentInfo, data: { toolCallId: string; success: boolean; result?: string; error?: string }): Promise<void> {
    if (!isInitialized() || this.unsaved.has(agent)) return;
    try {
      (await updateSubagentToolCall(agent.agentId, data.toolCallId, {
        success: data.success ? 1 : 0,
        result: data.result,
        error: data.error,
        completed_at: Date.now(),
      }));
    } catch { /* non-fatal */ }
  }

  /** Saved sub-agents of an agent. Whatever is only known from the database is no longer at work. */
  private async loadPersistedSubagents(parentAgentId: string): Promise<SubagentInfo[]> {
    if (!isInitialized()) return [];
    try {
      const rows = (await listSubagentRecords(parentAgentId));
      const result: SubagentInfo[] = [];
      for (const row of rows) {
        const toolCalls = (await listSubagentToolCalls(row.id)).map((tc): SubagentToolCall => {
          const resultText = tc.result;
          return {
            toolCallId: tc.tool_call_id ?? '',
            toolName: tc.tool_name,
            args: tc.arguments_json ? JSON.parse(tc.arguments_json) : {},
            completed: true,
            success: tc.completed_at == null ? undefined : tc.success === 1,
            result: resultText || undefined,
            error: tc.error ?? undefined,
            startedAt: tc.started_at ?? 0,
            completedAt: tc.completed_at ?? undefined,
          };
        });
        // Resolve potentially off-loaded turns_json + streaming_content via
        // the side-file store. Parse failures fall back to safe defaults so
        // a corrupt side file never breaks the overlay.
        const turnsText = row.turns_json;
        let turns: SubagentTurn[] = [];
        if (turnsText) {
          try { turns = JSON.parse(turnsText); } catch { turns = []; }
        }
        const streamingContent = row.streaming_content;
        result.push({
          agentId: row.id,
          parentAgentId: row.parent_agent_id,
          toolCallId: row.tool_call_id ?? '',
          name: row.agent_name,
          displayName: row.display_name ?? row.agent_name,
          description: row.description ?? '',
          agentType: row.agent_type ?? row.agent_name,
          status: row.status === 'running' ? 'cancelled' : row.status === 'idle' ? 'completed' : row.status as SubagentInfo['status'],
          startedAt: row.started_at,
          completedAt: row.completed_at ?? undefined,
          durationMs: row.duration_ms ?? undefined,
          model: row.model ?? undefined,
          totalTokens: row.total_tokens ?? undefined,
          totalToolCalls: row.total_tool_calls ?? undefined,
          error: row.error ?? undefined,
          progress: row.progress_json ? JSON.parse(row.progress_json) : { toolCallsCompleted: 0, totalInputTokens: 0, totalOutputTokens: 0 },
          streamingContent,
          turns,
          toolCalls,
        });
      }
      return result;
    } catch { return []; }
  }
}
