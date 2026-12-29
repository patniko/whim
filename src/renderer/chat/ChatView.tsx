import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronDown, Cpu, FileText, Flame, Folder, LoaderCircle, Lock, Smartphone, SquareTerminal, X } from 'lucide-react';
import type { ChatAttachment, ChatEvent, ChatMessage, ElicitationFieldValue, SessionEventMessage } from '../../shared/chat-types';
import type { AgentListAllItem } from '../../shared/ipc-contract';
import type { WhimAPI } from '../../shared/whim-api';
import { acknowledgeUserMessage, mergeHistoryWithLocal } from '../../shared/chat-identity';
import { isWebRemote } from '../transport-mode';
import { applyChatEvent, fromHistory, newRowId, openPrompts, reconcilePrompts, replayBufferedEvents, SUBAGENT_ROW } from './chat-events';
import { createEventBatch, finalizeMessages } from './event-batch';
import { plainFailure } from './failure-text';
import { MessageList } from './MessageList';
import { PromptBar } from './PromptBar';
import { RemoteOverlay } from './RemoteOverlay';
import { SubagentDetailOverlay } from './SubagentDetailOverlay';
import { WorkingIndicator } from './tiles/WorkingIndicator';
import { hasPendingInteraction, reopenPrompts, settlePrompt, type ChatHistoryPaging, type ChatHistorySource } from './transcript-layout';
import { useHistoryPaging } from './use-history-paging';

declare const whimAPI: WhimAPI;

export interface ChatViewProps {
  /** Missing in a new chat, whose first message starts the worker. */
  agentId?: string;
  /** What the worker was asked to do. In a new chat, text to start the message with. */
  agentPrompt?: string;
  agentStatus?: string;
  agentSource?: AgentListAllItem['source'];
  spaceId?: string;
  sandboxed?: boolean;
  yolo?: boolean;
  onClose: () => void;
  onOpenCli: (agentId: string) => void;
  onOpenCanvas?: (spaceId: string) => void;
}

type WorkerStatus = AgentListAllItem['status'];
type Status = 'new' | 'starting' | WorkerStatus;
/** What the chat shows about its worker. A new chat keeps the choices for the worker it will start here. */
type Worker = Pick<AgentListAllItem, 'selectedText' | 'source' | 'yoloMode' | 'sandboxed' | 'model'>;

const isWorkerStatus = (status: unknown): status is WorkerStatus =>
  status === 'running' || status === 'waiting-approval' || status === 'completed' || status === 'failed';

/** A terminal session counts as running for as long as its terminal is open. Only its events show real work. */
const shownStatus = (status: WorkerStatus, source?: string): WorkerStatus =>
  source === 'cli' && status === 'running' ? 'completed' : status;

function statusAfter(event: ChatEvent): WorkerStatus | undefined {
  switch (event.type) {
    case 'session.idle': return 'completed';
    case 'session.error': return 'failed';
    case 'assistant.message_delta':
    case 'assistant.reasoning_delta':
    case 'tool.start': return 'running';
    default: return undefined;
  }
}

const note = (eventType: SessionEventMessage['eventType'], message: string): SessionEventMessage =>
  ({ id: newRowId(), type: 'session_event', eventType, message, timestamp: new Date().toISOString() });

const userRow = (content: string, attachments?: ChatAttachment[]): ChatMessage =>
  ({ id: newRowId(), type: 'user', content, timestamp: new Date().toISOString(), ...(attachments?.length ? { attachments } : {}) });

/** Saved messages don't list their files, so keep showing the ones sent from here. */
function keepAttachments(rows: ChatMessage[], current: ChatMessage[]): ChatMessage[] {
  const sent = current.filter(row => row.type === 'user' && row.attachments);
  return rows.map(row => {
    if (row.type !== 'user' || row.attachments) return row;
    // The saved text has no leading @agent.
    const match = sent.find(mine => mine.type === 'user' && mine.content.endsWith(row.content));
    return match?.type === 'user' ? { ...row, attachments: match.attachments } : row;
  });
}

/** The newest thing worth reading aloud. Text that is still arriving is left out until it is complete. */
function latestNews(messages: ChatMessage[]): { id: string; text: string } | undefined {
  let finished: { id: string; text: string } | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const row = messages[index];
    if (row.type === 'user') break;
    if (hasPendingInteraction(row)) {
      const what = row.type === 'user_input' ? row.question : row.type === 'elicitation' ? row.message
        : row.type === 'approval' ? row.detail || row.path || row.intention || '' : row.target;
      return { id: row.id, text: `The worker needs an answer. ${what}` };
    }
    if (row.type === 'assistant' && !row.isStreaming) return { id: row.id, text: row.content };
    if (row.type !== 'session_event') continue;
    if (row.eventType !== 'completed') return { id: row.id, text: row.message };
    // "Completed" would cut off the answer it follows, so it only counts when there was none.
    finished = { id: row.id, text: row.message };
  }
  return finished;
}

/** Shows the same notice while the newest messages load as while older ones do. */
const FIRST_PAGE: ChatHistoryPaging = { hasOlder: false, loading: true, failed: false, loadOlder: () => {} };

export function ChatView(props: ChatViewProps) {
  return <ChatSession key={props.agentId || 'new'} {...props} />;
}

function ChatSession({
  agentId: givenId, agentPrompt = '', agentStatus, agentSource, spaceId, sandboxed, yolo, onClose, onOpenCli, onOpenCanvas,
}: ChatViewProps) {
  const [agentId, setAgentId] = useState(givenId);
  const [status, setStatus] = useState<Status>(() => !givenId ? 'new'
    : isWorkerStatus(agentStatus) ? shownStatus(agentStatus, agentSource) : 'completed');
  const [worker, setWorker] = useState<Worker>({
    selectedText: givenId ? agentPrompt : '', source: agentSource ?? 'sdk', yoloMode: !!yolo, sandboxed: !!sandboxed, model: null,
  });
  const [messages, setMessages] = useState<ChatMessage[]>(() =>
    givenId && agentPrompt && agentSource !== 'cli' ? [userRow(agentPrompt)] : []);
  const [loading, setLoading] = useState(!!givenId);
  /** What went wrong with the last thing the user did here. */
  const [notice, setNotice] = useState('');

  const batch = useRef<ReturnType<typeof createEventBatch>>(undefined);
  /** Set when the worker is stopped before its history has loaded. */
  const stopped = useRef<SessionEventMessage>(undefined);

  // ── Older messages ─────────────────────────────────────────
  const cursor = useRef<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const loadOlder = useCallback(async () => {
    if (!agentId || !cursor.current) return [];
    const page = await whimAPI.getAgentHistoryPage(agentId, { cursor: cursor.current });
    cursor.current = page.nextCursor;
    setHasOlder(!!page.nextCursor);
    return fromHistory(page.items);
  }, [agentId]);
  const historySource = useMemo<ChatHistorySource>(() => ({ hasOlder, loadOlder }), [hasOlder, loadOlder]);
  const historyPaging = useHistoryPaging(loading ? undefined : historySource, setMessages);

  // ── The worker's events, history and open prompts ──────────
  useEffect(() => {
    if (!agentId) return;
    let active = true;
    let loaded = false;
    let statusSeen = false;
    let watermark = 0;
    const early: ChatEvent[] = [];
    const seen = new Set<string>();
    const shownBefore = new Set(messages.map(row => row.id));
    const noteStatus = (next: WorkerStatus) => {
      statusSeen = true;
      setStatus(next);
    };
    const events = createEventBatch(event => {
      if (!active) return;
      const next = statusAfter(event);
      if (next) noteStatus(next);
      if (event.type === 'sandbox.disabled') setWorker(current => ({ ...current, sandboxed: false }));
      if (!loaded) {
        early.push(event);
        return;
      }
      const id = newRowId();
      const now = new Date().toISOString();
      setMessages(rows => applyChatEvent(rows, event, id, now));
    });
    batch.current = events;

    // Listen first, so nothing that happens while the rest loads is missed.
    const unsubscribe = [
      whimAPI.onChatEvent(agentId, event => {
        if (event.sequence !== undefined && event.sequence <= watermark) return;
        if (event.eventId) {
          if (seen.has(event.eventId)) return;
          seen.add(event.eventId);
          if (seen.size > 4096) seen.delete(seen.values().next().value!);
        }
        events.push(event);
      }),
      // Covers what the chat itself never hears about, like the worker being stopped from another window.
      whimAPI.onAgentStatusChanged(data => {
        if (data.agentId === agentId && isWorkerStatus(data.status)) noteStatus(data.status);
      }),
      whimAPI.onAgentYoloChanged(data => {
        if (data.agentId === agentId) setWorker(current => ({ ...current, yoloMode: data.enabled }));
      }),
    ];

    setLoading(true);
    void (async () => {
      const failed = (what: string) => (error: unknown) => {
        console.error(`[chat] Loading ${what} failed:`, error);
        return null;
      };
      const details = whimAPI.getAgent(agentId).then(found => {
        if (active && found) {
          setWorker(found);
          if (!statusSeen) setStatus(shownStatus(found.status, found.source));
        }
        return found;
      });
      const [history, pending, found] = await Promise.all([
        whimAPI.getAgentHistoryPage(agentId).catch(failed('history')),
        whimAPI.getPendingInteractions().catch(failed('open prompts')),
        details.catch(failed('worker details')),
      ]);
      if (!active) return;
      cursor.current = history?.nextCursor ?? null;
      setHasOlder(!!cursor.current);
      watermark = history?.watermark ?? 0;
      events.flush();
      loaded = true;
      const saved = fromHistory(history?.items ?? []);
      const open = pending ? openPrompts(pending, agentId) : undefined;
      const missed = early.filter(event => event.sequence === undefined || event.sequence > watermark);
      const over = found?.status === 'completed' || found?.status === 'failed';
      const missing = !history && givenId && (found?.source ?? agentSource) !== 'cca'
        ? [note('info', "This worker's earlier messages aren't available.")] : [];
      setMessages(current => {
        const sentMeanwhile = new Set(current.filter(row => !shownBefore.has(row.id)).map(row => row.id));
        const known = saved.length ? keepAttachments(saved, current)
          : current.length || !found?.selectedText || found.source === 'cli' ? current : [userRow(found.selectedText)];
        let rows = [...missing, ...mergeHistoryWithLocal(known, current, sentMeanwhile)];
        if (over) rows = finalizeMessages(rows);
        if (open) rows = reconcilePrompts(rows, open);
        return replayBufferedEvents(rows, missed, stopped.current);
      });
      setLoading(false);
    })();

    return () => {
      active = false;
      events.dispose();
      unsubscribe.forEach(stop => stop());
    };
  }, [agentId]);

  // ── What else the chat shows ───────────────────────────────
  const [models, setModels] = useState<Array<{ id: string; name?: string }>>([]);
  const [defaultModel, setDefaultModel] = useState('');
  useEffect(() => {
    whimAPI.listModels().then(setModels, error => console.warn('[chat] Loading models failed:', error));
    whimAPI.getSetting('model').then(model => setDefaultModel(model ?? ''), () => {});
  }, []);

  const [folder, setFolder] = useState<{ path: string; chosen?: boolean }>({ path: '' });
  useEffect(() => {
    let current = true;
    void (async () => {
      const own = agentId ? await whimAPI.getAgentWorkingDir(agentId).catch(() => null) : null;
      const path = own ?? await whimAPI.getSetting('workspace_root').catch(() => null);
      if (current && path) setFolder(known => !own && known.chosen ? known : { path });
    })();
    return () => { current = false; };
  }, [agentId]);

  const [hasCanvas, setHasCanvas] = useState(false);
  useEffect(() => {
    setHasCanvas(false);
    if (!spaceId || !onOpenCanvas) return;
    let current = true;
    whimAPI.canvasHasContent(spaceId).then(result => { if (current) setHasCanvas(result.hasContent); }, () => {});
    const unsubscribe = whimAPI.onCanvasContentUpdated(data => {
      if (data.spaceId === spaceId) setHasCanvas(data.content.trim().length > 0);
    });
    return () => { current = false; unsubscribe(); };
  }, [spaceId, onOpenCanvas]);

  const [remote, setRemote] = useState<{ enabled: boolean; url?: string }>({ enabled: false });
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [showRemote, setShowRemote] = useState(false);
  useEffect(() => {
    if (!agentId) return;
    let current = true;
    whimAPI.getAgentRemoteState(agentId).then(state => { if (current && !('error' in state)) setRemote(state); }, () => {});
    const unsubscribe = whimAPI.onAgentRemoteChanged(data => { if (data.agentId === agentId) setRemote(data); });
    return () => { current = false; unsubscribe(); };
  }, [agentId]);

  const isCloudJob = worker.source === 'cca';
  const [cloudUrl, setCloudUrl] = useState<string>();
  useEffect(() => {
    if (!agentId || !isCloudJob) return;
    let current = true;
    whimAPI.getCloudJobStatus(agentId).then(job => { if (current) setCloudUrl(job.pullRequest?.url ?? job.url); }, () => {});
    return () => { current = false; };
  }, [agentId, isCloudJob]);

  const [overlayAgentId, setOverlayAgentId] = useState<string | null>(null);

  // ── Actions ────────────────────────────────────────────────
  /** Runs something in the main process. If that fails, says so and puts back what was shown before. */
  const attempt = useCallback(async <T,>(action: () => Promise<T>, fallback: string, undo?: () => void) => {
    setNotice('');
    try {
      const result = await action();
      const error = (result as { error?: string } | undefined)?.error;
      if (error) throw new Error(error);
      return result as Exclude<T, { error: string }>;
    } catch (error) {
      undo?.();
      setNotice(plainFailure(error, fallback));
      return undefined;
    }
  }, []);

  const send = async (message: string, attachments: ChatAttachment[]): Promise<boolean> => {
    const row = userRow(message, attachments);
    const before = status;
    const idle = before !== 'running' && before !== 'waiting-approval';
    stopped.current = undefined;
    setMessages(rows => [...rows, row]);
    if (idle) setStatus(agentId ? 'running' : 'starting');
    const undo = () => {
      setMessages(rows => rows.filter(other => other.id !== row.id));
      if (idle) setStatus(current => current === 'running' || current === 'starting' ? before : current);
    };

    if (agentId) {
      const files = attachments.map(({ type, path, name }) => ({ type, path, displayName: name }));
      const result = await attempt(() => whimAPI.sendChatMessage(agentId, message, files.length ? files : undefined),
        "Your message wasn't sent. It's back in the box.", undo);
      const { messageId } = result ?? {};
      if (messageId) setMessages(rows => acknowledgeUserMessage(rows, row.id, messageId));
      return !!result;
    }

    // "@agent do this" starts that agent. On its own, "@agent" is just the message.
    const [, handle, rest] = /^@([a-z0-9][a-z0-9-]{0,31})\s+(\S[\s\S]*)$/i.exec(message) ?? [];
    const result = await attempt(() => whimAPI.quickLaunchAgent(rest ?? message, handle?.toLowerCase(), {
      ...(worker.model ? { model: worker.model } : {}),
      ...(attachments.length ? { attachments: attachments.map(({ path, name }) => ({ path, displayName: name })) } : {}),
      ...(worker.yoloMode ? { yolo: true } : {}),
      ...(remote.enabled ? { remote: true } : {}),
      ...(folder.chosen ? { workingDirectory: folder.path } : {}),
    }), "The worker couldn't be started. Your message is back in the box.", undo);
    if (!result) return false;
    setWorker(current => ({ ...current, selectedText: message }));
    setStatus('running');
    setAgentId(result.agentId);
    return true;
  };

  const stop = () => {
    if (!agentId) return;
    batch.current?.flush();
    const ending = note('stopped', 'Stopped');
    const open = messages.filter(hasPendingInteraction).map(prompt => prompt.requestId);
    if (loading) stopped.current = ending;
    setStatus('failed');
    // Main ends the open prompts as refused. Until it says so they are at least no longer answerable.
    setMessages(rows => [...finalizeMessages(reconcilePrompts(rows, [])), ending]);
    void attempt(() => whimAPI.abortAgent(agentId), "This worker couldn't be stopped. Try again.", () => {
      stopped.current = undefined;
      setStatus(status);
      setMessages(rows => reopenPrompts(rows.filter(row => row.id !== ending.id), open));
    });
  };

  const answer = useCallback((requestId: string, outcome: object, reply: () => Promise<unknown>) => {
    setMessages(rows => settlePrompt(rows, requestId, outcome));
    void attempt(reply, "Your answer didn't reach the worker. Try again.", () => setMessages(rows => reopenPrompts(rows, [requestId])));
  }, [attempt]);
  const respondToApproval = useCallback((requestId: string, approved: boolean) =>
    answer(requestId, { approved }, () => whimAPI.approveAgent(agentId!, requestId, approved)), [agentId, answer]);
  const respondToQuestion = useCallback((requestId: string, text: string, wasFreeform: boolean) =>
    answer(requestId, { answer: text, wasFreeform }, () => whimAPI.respondToUserInput(agentId!, requestId, text, wasFreeform)),
  [agentId, answer]);
  const respondToElicitation = useCallback((
    requestId: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, ElicitationFieldValue>,
  ) => answer(requestId, { action, content }, () => whimAPI.respondToElicitation(agentId!, requestId, action, content)),
  [agentId, answer]);
  const resolveSandbox = useCallback((owner: string, requestId: string, decision: 'allow-once' | 'allow-for-session' | 'disable') =>
    answer(requestId, { decision }, () => whimAPI.resolveSandboxBlock(owner, requestId, decision)), [answer]);
  const editSandbox = useCallback((handle: string) => whimAPI.openPersonaSandboxEditor(handle), []);

  const change = (setting: Partial<Worker>, save: (agentId: string) => Promise<unknown>) => {
    setWorker(current => ({ ...current, ...setting }));
    if (agentId) void attempt(() => save(agentId), "That couldn't be changed. Try again.", () => setWorker(worker));
  };
  const chooseFolder = async () => {
    const result = await attempt(() => whimAPI.selectFolder({ title: 'Choose a folder for this worker' }), "That folder can't be used.");
    if (result && 'path' in result) setFolder({ path: result.path, chosen: true });
  };
  const toggleRemote = async () => {
    if (!agentId) setRemote({ enabled: !remote.enabled });
    else if (remote.enabled) setShowRemote(true);
    else {
      setRemoteBusy(true);
      const result = await attempt(() => whimAPI.enableRemote(agentId), "Remote control couldn't be turned on. Try again.");
      setRemoteBusy(false);
      if (result) {
        setRemote(result);
        setShowRemote(true);
      }
    }
  };
  const resetRemote = async () => {
    const result = await whimAPI.resetAgentRemote(agentId!).catch(error => ({ error: String(error) }));
    if ('error' in result) return plainFailure(result.error, "The link couldn't be reset. Try again.");
    return result.changed ? 'The new link is ready' : 'The link is still the same';
  };
  const disableRemote = async () => {
    const result = await whimAPI.disableRemote(agentId!).catch(error => ({ error: String(error) }));
    if ('error' in result) return plainFailure(result.error, "Remote control couldn't be turned off. Try again.");
    setRemote({ enabled: false });
    setShowRemote(false);
  };

  // ── What the screen reader hears ───────────────────────────
  const [announcement, setAnnouncement] = useState('');
  const heard = useRef<string | undefined>(undefined);
  const quiet = useRef(true);
  useEffect(() => {
    const news = latestNews(messages);
    // Opening a chat doesn't read out how it ended last time.
    if (!loading && !quiet.current && news && news.id !== heard.current) setAnnouncement(news.text);
    heard.current = news?.id;
    quiet.current = loading;
  }, [messages, loading]);

  // ── Layout ─────────────────────────────────────────────────
  const inBrowser = isWebRemote();
  // A failed command that only offers a retry doesn't hold the worker up.
  const needsAnswer = useMemo(() => messages.some(row => hasPendingInteraction(row) &&
    !(row.type === 'sandbox_block' && row.source === 'post-tool-shell')), [messages]);
  const busy = status === 'starting' || status === 'running' || status === 'waiting-approval' || needsAnswer;
  const activity = useMemo(() => currentActivity(messages), [messages]);
  const folderName = folder.path.split(/[\\/]/).filter(Boolean).pop() ?? folder.path;
  const title = worker.selectedText || (agentId ? 'Worker' : 'New worker');
  const modelName = (id: string) => models.find(model => model.id === id)?.name || id;

  // A browser can't pass these along with the first message, so there they appear once the worker runs.
  const toolbar = (agentId || !inBrowser) && (
    <>
      {inBrowser ? folderName && <span className="chat-toolbar-item" title={folder.path}><Folder size={13} aria-hidden /> {folderName}</span> : (folder.path || !agentId) && (
        <button type="button" className="chat-toolbar-item" title={agentId ? `Open ${folder.path}` : folder.path || undefined}
          aria-label={agentId ? `Open folder ${folderName}` : `Folder for this worker: ${folderName || 'none'}`}
          onClick={() => agentId ? void attempt(() => whimAPI.openPath(folder.path), "The folder couldn't be opened.") : void chooseFolder()}>
          <Folder size={13} aria-hidden />
          <span className="chat-toolbar-text">{folderName || 'Choose a folder'}</span>
          {!agentId && <ChevronDown size={12} aria-hidden />}
        </button>
      )}
      <label className="chat-toolbar-item" title="Model">
        <Cpu size={13} aria-hidden />
        <select className="chat-toolbar-select" aria-label="Model" value={worker.model ?? ''}
          onChange={event => change({ model: event.target.value || null }, id => whimAPI.setChatModel(id, event.target.value))}>
          {(!agentId || !worker.model) && (
            <option value="" disabled={!!agentId}>{defaultModel ? `Default (${modelName(defaultModel)})` : 'Default model'}</option>
          )}
          {worker.model && !models.some(model => model.id === worker.model) && <option value={worker.model}>{worker.model}</option>}
          {models.map(model => <option key={model.id} value={model.id}>{model.name || model.id}</option>)}
        </select>
      </label>
      <button type="button" className={`chat-toolbar-item chat-yolo${worker.yoloMode ? ' active' : ''}`} aria-pressed={worker.yoloMode}
        title={worker.yoloMode ? 'Approves everything without asking' : 'Asks before anything risky. Turn on to approve everything without asking.'}
        onClick={() => change({ yoloMode: !worker.yoloMode }, id => whimAPI.setAgentYolo(id, !worker.yoloMode))}>
        <Flame size={13} aria-hidden /> YOLO
      </button>
    </>
  );

  return (
    <div className="chat-container">
      <header className="chat-header">
        <button type="button" className="header-icon-btn" onClick={onClose} title="Back (Esc)" aria-label="Back"><ArrowLeft size={16} aria-hidden /></button>
        <h2 className="chat-header-title" title={title}>{title}</h2>
        <div className="header-actions">
          {spaceId && onOpenCanvas && hasCanvas && (
            <button type="button" className="header-icon-btn" onClick={() => onOpenCanvas(spaceId)} title="Open canvas" aria-label="Open canvas"><FileText size={16} aria-hidden /></button>
          )}
          {agentId && !isCloudJob && !inBrowser && (
            <button type="button" className="header-icon-btn" onClick={() => onOpenCli(agentId)} title="Open in Copilot CLI" aria-label="Open in Copilot CLI"><SquareTerminal size={16} aria-hidden /></button>
          )}
          {worker.source === 'sdk' && (agentId || !inBrowser) && (
            <button type="button" className={`header-icon-btn chat-remote-icon-btn${remote.enabled ? ' active' : ''}`}
              onClick={() => void toggleRemote()} disabled={remoteBusy} aria-pressed={agentId ? undefined : remote.enabled} aria-label="Remote control"
              title={!agentId ? (remote.enabled ? 'Remote control will be on for this worker' : 'Turn on remote control for this worker')
                : remote.enabled ? 'Remote control is on. Show the link.' : 'Turn on remote control'}>
              {remoteBusy ? <LoaderCircle size={16} className="icon-busy" aria-hidden /> : <Smartphone size={16} aria-hidden />}
            </button>
          )}
        </div>
      </header>

      {worker.sandboxed && (
        <div className="chat-sandbox-banner">
          <Lock size={13} aria-hidden />
          <strong>Sandbox on</strong>
          <span className="chat-sandbox-banner-sub">This worker can only use what its sandbox allows.</span>
          {agentId && !inBrowser && (
            <button type="button" className="chat-link-btn"
              onClick={() => void attempt(() => whimAPI.disableSandbox(agentId), "The sandbox couldn't be turned off. Try again.")}>
              Turn off
            </button>
          )}
        </div>
      )}

      <MessageList
        messages={messages}
        emptyText={loading ? 'Loading messages…' : agentId ? 'No messages yet.' : 'Your first message starts a worker.'}
        historyPaging={loading ? FIRST_PAGE : historyPaging}
        onApprovalRespond={respondToApproval}
        onUserInputRespond={respondToQuestion}
        onElicitationRespond={respondToElicitation}
        onSandboxResolve={resolveSandbox}
        onEditSandboxConfig={inBrowser ? undefined : editSandbox}
        parentAgentId={agentId}
        onOpenSubagentDetail={setOverlayAgentId}
      />
      <div className="chat-sr-only" aria-live="polite">{announcement}</div>

      {busy && !needsAnswer && <WorkingIndicator label={status === 'starting' ? 'Starting' : 'Working'} {...activity} />}

      {notice && (
        <div className="chat-notice" role="alert">
          <span>{notice}</span>
          <button type="button" className="row-action" onClick={() => setNotice('')} title="Dismiss" aria-label="Dismiss"><X size={14} aria-hidden /></button>
        </div>
      )}

      {isCloudJob ? (
        <div className="chat-cloud-job">
          This worker runs on GitHub, so you can follow it there.
          {cloudUrl && <a href={cloudUrl} target="_blank" rel="noopener noreferrer">Open on GitHub</a>}
        </div>
      ) : (
        <PromptBar
          draftKey={agentId ?? 'new'}
          initialText={givenId ? undefined : agentPrompt}
          onSend={send}
          onProblem={setNotice}
          busy={busy}
          onAbort={agentId ? stop : undefined}
          // Also what keeps a second message from starting a second worker.
          blocked={status === 'starting' ? 'The worker is starting. You can send this in a moment.'
            : needsAnswer ? 'Answer the request above first.' : undefined}
          toolbar={toolbar || undefined}
          placeholder={!agentId ? 'What should the worker do?'
            : needsAnswer ? 'Answer the request above to continue'
            : busy ? 'Add something for it to do next'
            : 'Send a follow-up'}
        />
      )}

      {showRemote && remote.enabled && (
        <RemoteOverlay url={remote.url} onReset={resetRemote} onDisable={disableRemote} onClose={() => setShowRemote(false)} />
      )}
      {overlayAgentId && agentId && (
        <SubagentDetailOverlay key={overlayAgentId} parentAgentId={agentId} agentId={overlayAgentId} onClose={() => setOverlayAgentId(null)} />
      )}
    </div>
  );
}

/** One line about what the worker is doing, taken from the rows it is still filling. */
function currentActivity(messages: ChatMessage[]): { thinkingPreview?: string; outputPreview?: string; activeToolName?: string } {
  const tail = (text: string) => {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > 80 ? `…${line.slice(-80)}` : line;
  };
  let activeToolName: string | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const row = messages[index];
    if (!activeToolName && row.type === 'tool_call' && !row.completed && row.toolName !== SUBAGENT_ROW) activeToolName = row.toolName;
    if (row.type === 'reasoning' && row.isStreaming) return { activeToolName, thinkingPreview: tail(row.content) };
    if (row.type === 'assistant' && row.isStreaming) return { activeToolName, outputPreview: tail(row.content) };
    if (row.type === 'user' || row.type === 'assistant') break;
  }
  return { activeToolName };
}
