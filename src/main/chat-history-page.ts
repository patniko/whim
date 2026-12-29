import type Database from "better-sqlite3";
import type {
  ChatAttachment,
  ChatMessage,
  ApprovalMessage,
  SandboxBlockMessage,
  ToolCallMessage,
  UserInputMessage,
  ElicitationMessage,
} from "../shared/chat-types";
import type { ChatHistoryPage, PageRequest } from "../shared/paging";
import { decodeCursor, encodeCursor, pageLimit } from "./paged-queries";
import { permissionDetail, permissionPath, wasApproved } from "./permission-detail";
import { isHiddenMessage } from "./transcript-events";
import { HISTORY_COMPLETE_EVENT, RUNTIME_HISTORY_REQUIRED_EVENT } from "../shared/chat-history";

export function createChatProjection(db: Database.Database): void {
  db.exec(`
    CREATE TABLE chat_messages (
      agent_id TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL,
      kind TEXT NOT NULL, identity TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(agent_id, id)
    );
    CREATE INDEX idx_chat_messages_page ON chat_messages(agent_id, seq DESC, id);
    CREATE INDEX idx_chat_messages_identity ON chat_messages(agent_id, kind, identity);
    CREATE TABLE chat_projection (agent_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
    CREATE TRIGGER chat_projection_delete AFTER DELETE ON agent_chat_events BEGIN
      DELETE FROM chat_messages WHERE agent_id = old.agent_id;
      DELETE FROM chat_projection WHERE agent_id = old.agent_id;
    END;
  `);
}

function toChatAttachments(attachments: Array<{ type?: string; path?: string; displayName?: string }> = []) {
  const files = attachments
    .filter((attachment) => (attachment.type === "file" || attachment.type === "directory") && attachment.path)
    .map((attachment): ChatAttachment => ({
      type: "file",
      name: attachment.displayName || attachment.path!,
      path: attachment.path!,
    }));
  return files.length ? { attachments: files } : {};
}

/** The tool name of a row that stands for a sub-agent, as in the live chat. */
const SUBAGENT_ROW = "__subagent__";

interface RawEvent {
  seq: number;
  event_id: string | null;
  type: string;
  timestamp: string;
  payload: string;
}

export function projectChatHistory(db: Database.Database, agentId: string): number {
  const previous =
    (
      db.prepare("SELECT seq FROM chat_projection WHERE agent_id = ?").get(agentId) as
        | { seq: number }
        | undefined
    )?.seq ?? 0;
  let watermark = previous;
  const insert =
    db.prepare(`INSERT INTO chat_messages(agent_id,id,seq,kind,identity,payload) VALUES (?,?,?,?,?,?)
    ON CONFLICT(agent_id,id) DO UPDATE SET payload=excluded.payload`);
  const update = (kind: string, identity: string, apply: (message: ChatMessage) => ChatMessage): boolean => {
    const row = db
      .prepare(
        "SELECT id,payload FROM chat_messages WHERE agent_id=? AND kind=? AND identity=? ORDER BY seq DESC LIMIT 1",
      )
      .get(agentId, kind, identity) as { id: string; payload: string } | undefined;
    if (row)
      db.prepare("UPDATE chat_messages SET payload=? WHERE agent_id=? AND id=?").run(
        JSON.stringify(apply(JSON.parse(row.payload))),
        agentId,
        row.id,
      );
    return !!row;
  };
  // Materialize once, row-by-row in the storage worker. Subsequent reads only
  // normalize the appended suffix; no page parses the full transcript in a UI.
  db.transaction(() => {
    const events = db.prepare(
      "SELECT seq,event_id,type,timestamp,payload FROM agent_chat_events WHERE agent_id=? AND seq>? ORDER BY seq LIMIT 1",
    );
    for (
      let raw = events.get(agentId, watermark) as RawEvent | undefined;
      raw;
      raw = events.get(agentId, watermark) as RawEvent | undefined
    ) {
      watermark = raw.seq;
      if (Buffer.byteLength(raw.payload) > 16 * 1024 * 1024)
        throw new Error("Persisted chat event exceeds the 16 MiB normalization budget");
      const data = JSON.parse(raw.payload);
      if (!data || typeof data !== "object" || data._serializationError)
        throw new Error("Invalid persisted chat payload");
      const type = raw.type.replace(/^(user|assistant|tool|session)_/, "$1.");
      const timestamp = raw.timestamp;
      let id = `history:${agentId}:${raw.event_id ?? raw.seq}`;
      let message: ChatMessage | undefined;
      let identity = "";
      // A sub-agent's own work shows in its own view, and text the user never sent shows nowhere.
      if (data.agentId && !/^(subagent|permission|elicitation)\./.test(type)) continue;
      if (type === "user.message" && isHiddenMessage(data)) continue;
      if (type === "user.message") {
        if (data.messageId || raw.event_id) id = `user:${data.messageId || raw.event_id}`;
        const content = data.content || data.prompt || data.message || "";
        if (content) message = { id, type: "user", content, ...toChatAttachments(data.attachments), timestamp };
      } else if (type === "assistant.message") {
        if (data.messageId) id = `assistant:${data.messageId}`;
        const content = data.content || data.message || "";
        if (content) message = { id, type: "assistant", content, isStreaming: false, timestamp };
      } else if (type === "assistant.reasoning") {
        identity = data.reasoningId || "";
        if (identity) id = `reasoning:${identity}`;
        if (data.content)
          message = {
            id,
            type: "reasoning",
            reasoningId: identity,
            content: data.content,
            isStreaming: false,
            timestamp,
          };
      } else if (type === "tool.execution_start") {
        identity = data.toolCallId || "";
        const args = data.arguments || data.toolArgs || {};
        message = data.toolName === "ask_user" ? {
          id,
          type: "user_input",
          requestId: identity,
          agentId,
          question: args.question || "",
          choices: args.choices,
          allowFreeform: args.allow_freeform ?? true,
          responded: false,
          timestamp,
        } : {
          id,
          type: "tool_call",
          toolCallId: identity,
          toolName: data.toolName || "tool",
          args,
          completed: false,
          timestamp,
        };
      } else if (type === "tool.execution_complete") {
        const result: string = typeof data.result === "string"
          ? data.result
          : (data.result?.detailedContent ?? data.result?.content ?? "");
        const answered = update("user_input", data.toolCallId || "", (value) => {
          // The words `ask_user` reports the answer with.
          const reply = /^User (responded|selected): ([\s\S]*)$/.exec(result);
          return {
            ...(value as UserInputMessage),
            responded: true,
            answer: reply?.[2] ?? "",
            wasFreeform: reply?.[1] !== "selected",
          };
        });
        if (!answered) update("tool_call", data.toolCallId || "", (value) => (
          // The call that starts a sub-agent can return at once. The sub-agent reports its own end.
          (value as ToolCallMessage).toolName === SUBAGENT_ROW && data.success !== false ? value : {
            ...(value as ToolCallMessage),
            completed: true,
            success: data.success !== false,
            result,
            error: data.error?.message,
          }));
      } else if (type === "subagent.started") {
        identity = data.toolCallId || "";
        const args = {
          name: data.agentName,
          displayName: data.agentDisplayName,
          description: data.agentDescription,
          agentType: data.agentName,
          agentId: data.agentId,
        };
        const known = update("tool_call", identity, (value) => ({
          ...(value as ToolCallMessage), toolName: SUBAGENT_ROW, args: { ...(value as ToolCallMessage).args, ...args },
        }));
        if (!known) message = {
          id, type: "tool_call", toolCallId: identity, toolName: SUBAGENT_ROW, args, completed: false, timestamp,
        };
      } else if (type === "subagent.completed" || type === "subagent.failed") {
        const { agentId: subagentId, durationMs, model, totalTokens, totalToolCalls } = data;
        const failed = type === "subagent.failed";
        update("tool_call", data.toolCallId || "", (value) => ({
          ...(value as ToolCallMessage),
          completed: true,
          success: failed ? false : data.cancelled ? undefined : true,
          error: failed ? (data.error?.message ?? data.error) : undefined,
          args: { ...(value as ToolCallMessage).args, agentId: subagentId, durationMs, model, totalTokens, totalToolCalls },
        }));
      } else if (type === "permission.requested") {
        const request = data.permissionRequest || data;
        identity = data.requestId || request.toolCallId || "";
        if (request.requestSandboxBypass) message = {
          id,
          type: "sandbox_block",
          requestId: identity,
          agentId,
          source: "permission",
          kind: request.kind,
          target: permissionDetail(request),
          intention: request.requestSandboxBypassReason ?? request.intention,
          responded: false,
          timestamp,
        };
        else if (!data.resolvedByHook) message = {
          id,
          type: "approval",
          requestId: identity,
          agentId,
          permissionKind: request.kind || "permission",
          intention: request.intention,
          path: permissionPath(request),
          detail: permissionDetail(request),
          responded: false,
          timestamp,
        };
      } else if (type === "permission.completed") {
        const approved = wasApproved(data.result?.kind);
        if (data.decisionSource === "host_policy") {
          // whim allowed it without asking, so the live chat never showed a prompt.
          db.prepare("DELETE FROM chat_messages WHERE agent_id=? AND kind='approval' AND identity=?")
            .run(agentId, data.requestId || "");
        } else {
          update("approval", data.requestId || "", (value) => ({
            ...(value as ApprovalMessage), responded: true, approved,
          }));
          update("sandbox_block", data.requestId || "", (value) => ({
            ...(value as SandboxBlockMessage), responded: true, decision: approved ? "allow-once" : "deny",
          }));
        }
      } else if (type === "elicitation.requested") {
        identity = data.requestId || "";
        message = {
          id,
          type: "elicitation",
          requestId: identity,
          agentId,
          message: data.message || "",
          requestedSchema: data.requestedSchema,
          mode: data.mode,
          url: data.url,
          elicitationSource: data.elicitationSource,
          responded: false,
          timestamp,
        };
      } else if (type === "elicitation.completed") {
        update("elicitation", data.requestId || "", (value) => ({
          ...(value as ElicitationMessage),
          responded: true,
          action: data.action,
          content: data.content,
        }));
      } else if (type === "session.error") {
        message = {
          id,
          type: "session_event",
          eventType: "error",
          message: data.message || "Unknown error",
          timestamp,
        };
      }
      if (message)
        insert.run(agentId, id, raw.seq, message.type, identity, JSON.stringify(message));
    }
    db.prepare(
      "INSERT INTO chat_projection(agent_id,seq) VALUES (?,?) ON CONFLICT(agent_id) DO UPDATE SET seq=excluded.seq",
    ).run(agentId, watermark);
  })();
  return watermark;
}

export function queryChatHistoryPage(
  db: Database.Database,
  agentId: string,
  request: PageRequest = {},
  scope = `chat:${agentId}`,
): ChatHistoryPage & { runtimeSessionId?: string; complete?: boolean } {
  if (typeof agentId !== "string" || !agentId) throw new Error("Invalid agent ID");
  const limit = pageLimit(request);
  const keys = decodeCursor(request.cursor, scope, 1);
  if (keys && (!Number.isSafeInteger(keys[0]) || Number(keys[0]) < 1))
    throw new Error("Invalid history cursor");
  const watermark = projectChatHistory(db, agentId);
  const source = db.prepare(
    "SELECT json_extract(payload,'$.sessionId') AS session_id FROM agent_chat_events WHERE agent_id=? AND type=? ORDER BY seq DESC LIMIT 1",
  ).get(agentId, RUNTIME_HISTORY_REQUIRED_EVENT) as { session_id: unknown } | undefined;
  const runtimeSessionId = source?.session_id;
  if (source && (typeof runtimeSessionId !== "string" || !runtimeSessionId))
    throw new Error("Invalid runtime history source");
  const complete = db.prepare("SELECT 1 FROM agent_chat_events WHERE agent_id=? AND type=?").get(agentId, HISTORY_COMPLETE_EVENT);
  const sourceMetadata = {
    ...(typeof runtimeSessionId === "string" ? { runtimeSessionId } : {}), ...(complete ? { complete: true } : {}),
  };
  const before = keys ? Number(keys[0]) : watermark + 1;
  const rows = db
    .prepare(
      "SELECT seq,payload FROM chat_messages WHERE agent_id=? AND seq<? ORDER BY seq DESC LIMIT ?",
    )
    .iterate(agentId, before, limit + 1) as Iterable<{ seq: number; payload: string }>;
  const total = (
    db.prepare("SELECT count(*) AS n FROM chat_messages WHERE agent_id=?").get(agentId) as {
      n: number;
    }
  ).n;
  const items: (ChatMessage & { sequence: number })[] = [];
  let bytes = Buffer.byteLength(JSON.stringify({
    items: [], total, watermark, nextCursor: encodeCursor(scope, [before]), ...sourceMetadata,
  }));
  if (bytes > 4 * 1024 * 1024) throw new Error("Transcript metadata exceeds the 4 MiB page budget");
  let last: number | undefined;
  let more = false;
  for (const row of rows) {
    if (items.length === limit) {
      more = true;
      break;
    }
    const size = Buffer.byteLength(row.payload) + Buffer.byteLength(JSON.stringify({ sequence: row.seq }));
    if (size > 4 * 1024 * 1024 || (items.length === 0 && bytes + size > 4 * 1024 * 1024))
      throw new Error("One message in this conversation is too large to show.");
    if (bytes + size > 4 * 1024 * 1024) {
      more = true;
      break;
    }
    bytes += size;
    items.push({ ...JSON.parse(row.payload), sequence: row.seq });
    last = row.seq;
  }
  if (!keys) {
    const ids = new Set(items.map(message => message.id));
    const pending = db.prepare(`SELECT id,seq,payload FROM chat_messages WHERE agent_id=?
      AND kind IN ('approval','elicitation','user_input','sandbox_block') AND json_extract(payload,'$.responded')=0 ORDER BY seq`)
      .iterate(agentId) as Iterable<{ id: string; seq: number; payload: string }>;
    for (const row of pending) {
      if (ids.has(row.id)) continue;
      bytes += Buffer.byteLength(row.payload) + Buffer.byteLength(JSON.stringify({ sequence: row.seq }));
      if (bytes > 4 * 1024 * 1024) throw new Error("Pending interactions exceed the 4 MiB transcript page budget");
      items.push({ ...JSON.parse(row.payload), sequence: row.seq });
    }
  }
  return {
    items: items.sort((a, b) => a.sequence - b.sequence),
    total,
    watermark,
    nextCursor: more && last !== undefined ? encodeCursor(scope, [last]) : null,
    ...sourceMetadata,
  };
}
