import {
  createAgentSession,
  updateAgentSessionStatus,
  updateAgentSessionId,
  updateAgentSessionModel,
  updateAgentSessionYolo,
  getAgentSession,
  listAgentSessions,
  appendAgentChatEvent,
  listAgentChatEvents,
  listAgentHistoryPage,
} from '../storage';
import type { AgentSession, AgentChatEvent } from '../../shared/types';
import type { AgentRecord } from './agent-registry';
import { HISTORY_COMPLETE_EVENT, RUNTIME_HISTORY_REQUIRED_EVENT } from '../../shared/chat-history';

/** What whim saves about agents. Methods that take a record save nothing for an ephemeral one. */
export class AgentPersistence {
  /** Save an agent whim is launching. */
  async createFromRecord(record: AgentRecord, workingDir: string): Promise<void> {
    if (record.ephemeral) return;
    const now = new Date().toISOString();
    await createAgentSession({
      id: record.agentId,
      session_id: record.sessionId,
      space_id: record.spaceId === '__workspace__' ? null : record.spaceId,
      prompt: record.selectedText,
      status: record.status,
      summary: record.summary,
      working_dir: workingDir,
      source: 'sdk',
      persona_handle: record.personaHandle ?? null,
      quoted_text: record.commentContext?.quotedText || null,
      comment_thread_id: record.commentContext?.threadId ?? null,
      run_location: record.runLocation ?? 'local',
      yolo_mode: record.yoloMode === true,
      model: record.model ?? null,
      created_at: now,
      updated_at: now,
    });
    await appendAgentChatEvent(record.agentId, {
      event_id: 'whim:history-complete', type: HISTORY_COMPLETE_EVENT, timestamp: now, payload: '{}',
    });
  }

  async updateStatus(record: AgentRecord): Promise<void> {
    if (record.ephemeral) return;
    await updateAgentSessionStatus(record.agentId, record.status, record.summary);
  }

  /** Save the per-session yolo (auto-approve) flag. */
  async updateYolo(record: AgentRecord, enabled: boolean): Promise<void> {
    if (record.ephemeral) return;
    await updateAgentSessionYolo(record.agentId, enabled);
  }

  async updateModel({ agentId, model, ephemeral }: Pick<AgentRecord, 'agentId' | 'model' | 'ephemeral'>): Promise<void> {
    if (ephemeral || !model) return;
    await updateAgentSessionModel(agentId, model);
  }

  async getSession(agentId: string): Promise<AgentSession | null> {
    return (await getAgentSession(agentId));
  }

  async listSessions(): Promise<AgentSession[]> {
    return (await listAgentSessions());
  }

  async updateSessionStatus(agentId: string, status: string, summary: string): Promise<void> {
    (await updateAgentSessionStatus(agentId, status, summary));
  }

  /** Save the runtime session that now carries the conversation, and where it runs. */
  async updateSessionId(record: AgentRecord): Promise<void> {
    if (record.ephemeral) return;
    await updateAgentSessionId(record.agentId, record.sessionId, record.runLocation ?? 'local');
  }

  /**
   * Call this before whim follows an existing session. Resolves true when the
   * conversation has to be read from the runtime, because parts of it are not
   * saved: older versions did not save everything, and an agent at GitHub may
   * have gone on while whim was closed.
   */
  async prepareHistoryMirror({ id: agentId, session_id: sessionId, run_location }: AgentSession): Promise<boolean> {
    const page = await listAgentHistoryPage(agentId, { limit: 1 });
    if (page.runtimeSessionId) return page.runtimeSessionId === sessionId;
    if (page.complete && run_location !== 'cloud') return false;
    await appendAgentChatEvent(agentId, {
      event_id: `whim:runtime-history:${sessionId}`,
      type: RUNTIME_HISTORY_REQUIRED_EVENT,
      timestamp: new Date().toISOString(),
      payload: JSON.stringify({ sessionId }),
    });
    return true;
  }

  /**
   * Append a chat event to the saved transcript. The caller observes failures;
   * an acknowledgement means the log is durable.
   */
  async appendChatEvent(
    record: AgentRecord,
    event: { event_id: string | null; type: string; timestamp: string; payload: string },
  ): Promise<number | undefined> {
    if (record.ephemeral) return;
    return appendAgentChatEvent(record.agentId, event);
  }

  /** Read the saved transcript for an agent, ordered oldest-first. */
  async listChatEvents(agentId: string): Promise<AgentChatEvent[]> {
    return await listAgentChatEvents(agentId);
  }
}
