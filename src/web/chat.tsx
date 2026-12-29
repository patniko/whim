import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Check, LoaderCircle, X } from 'lucide-react';
import { VirtualRows } from '../renderer/views/VirtualRows';
import type { ChatEvent } from '../shared/chat-types';
import type { AgentListAllItem, CloudJobPollResult } from '../shared/ipc-contract';
import { explain, explainResult } from './lib/explain';
import { humanizeToolName } from './lib/format';
import { OpenChat, SendError } from './lib/open-chat';
import type { Bubble } from './lib/transcript';
import { useBackButton } from './lib/back';
import { useDraft } from './lib/use-draft';
import { PromptCard } from './prompts';
import { RichText } from './rich-text';
import { Empty, LoadError, ScreenHeader, useWhim, useWhimEvents } from './whim';
import { isActive, WorkerInfo, workerTitle } from './workers';

const rowId = (row: Bubble) => row.id;

/** What a worker did, with a way to answer it. */
export function WorkerScreen({ agentId, onClose }: { agentId: string; onClose: () => void }) {
  const { client, resyncs, attempt } = useWhim();
  // Undefined while loading, null when it doesn't exist anymore.
  const [worker, setWorker] = useState<AgentListAllItem | null>();
  const [failed, setFailed] = useState(false);
  useBackButton(onClose);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setWorker(await client.invoke('agent:get', agentId));
    } catch (error) {
      console.warn('[web] Worker could not be loaded:', error);
      setFailed(true);
    }
  }, [client, agentId]);
  useEffect(() => { void load(); }, [load, resyncs]);
  useWhimEvents(({ channel, payload }) => {
    if (channel.startsWith('agent:') && (payload as { agentId?: string }).agentId === agentId) void load();
  });

  return (
    <div className="screen">
      <ScreenHeader title={worker ? workerTitle(worker) : 'Worker'} subtitle={worker && <WorkerInfo worker={worker} />} onBack={onClose}>
        {worker && isActive(worker) && (
          <button onClick={() => void attempt('Could not stop this worker.', () => client.invoke('agent:abort', agentId))}>Stop</button>
        )}
      </ScreenHeader>
      {worker === undefined && (failed ? <LoadError message="Could not load this worker." retry={load} /> : <p className="empty">Loading…</p>)}
      {worker === null && <Empty title="This worker was deleted" />}
      {worker && (worker.source === 'cca' ? <CloudAgent worker={worker} /> : <Conversation worker={worker} />)}
    </div>
  );
}

function Conversation({ worker }: { worker: AgentListAllItem }) {
  const { client, prompts, resyncs } = useWhim();
  const { agentId } = worker;
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const chat = useMemo(() => new OpenChat(client, agentId, redraw), [client, agentId]);
  const { scroller, onScroll, followAgain } = useConversationScroll(chat);
  useEffect(() => () => chat.close(), [chat]);
  useEffect(() => { void chat.load(); }, [chat, resyncs]);
  useWhimEvents(({ channel, payload }) => {
    if (channel === 'chat:event' && (payload as { agentId: string }).agentId === agentId) chat.receive(payload as ChatEvent);
  });

  const waiting = prompts.filter((prompt) => prompt.agentId === agentId);
  // Files a worker mentions are in its space.
  const documentId = worker.spaceId === '__workspace__' ? undefined : worker.spaceId;
  return (
    <>
      <div className="scroll chat" ref={scroller} onScroll={onScroll} tabIndex={0} aria-label="Conversation">
        <div>
          {chat.older === 'loading' && <p className="hint">Loading older messages…</p>}
          {chat.older === 'failed' && <LoadError message="Could not load older messages." retry={() => void chat.loadOlder()} />}
          {chat.state === 'loading' && <p className="empty">Loading…</p>}
          {chat.state === 'failed' && <LoadError message="Could not load this conversation." retry={() => void chat.load()} />}
          {chat.state === 'ready' && chat.rows.length === 0 && <Empty title="No messages yet" />}
          <VirtualRows rows={chat.rows} rowId={rowId} render={(row) => <Row row={row} documentId={documentId} />} />
        </div>
      </div>
      {waiting.length > 0 && (
        <div className="scroll waiting">{waiting.map((prompt) => <PromptCard key={prompt.requestId} prompt={prompt} />)}</div>
      )}
      <Composer chat={chat} agentId={agentId} onSend={followAgain} />
    </>
  );
}

/** This close to the end counts as being there. */
const AT_END = 32;

/**
 * Keeps the newest message in view until the user scrolls up, and loads older
 * messages before the user gets to the first one.
 */
function useConversationScroll(chat: OpenChat) {
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const last = useRef({ top: 0, height: 0 });

  const settle = useCallback(() => {
    const node = scroller.current!;
    if (following.current) node.scrollTop = node.scrollHeight;
    last.current = { top: node.scrollTop, height: node.scrollHeight };
    if (chat.older === 'more' && node.scrollTop < Math.max(800, node.clientHeight * 1.5)) void chat.loadOlder();
  }, [chat]);

  useLayoutEffect(settle);
  useEffect(() => {
    // Pictures that finish loading and the phone's keyboard change sizes, too.
    const observer = new ResizeObserver(settle);
    observer.observe(scroller.current!);
    observer.observe(scroller.current!.firstElementChild!);
    return () => observer.disconnect();
  }, [settle]);

  const onScroll = () => {
    const { scrollTop, scrollHeight, clientHeight } = scroller.current!;
    if (scrollHeight - clientHeight - scrollTop <= AT_END) following.current = true;
    // Messages that turn out shorter move the list up as well, but that isn't the user.
    else if (scrollTop < last.current.top && scrollHeight === last.current.height) following.current = false;
    settle();
  };
  const followAgain = () => {
    following.current = true;
    settle();
  };
  return { scroller, onScroll, followAgain };
}

const Row = memo(function Row({ row, documentId }: { row: Bubble; documentId?: string }) {
  switch (row.kind) {
    case 'user': return <div className="bubble mine">{row.text}</div>;
    case 'assistant': return <div className="bubble"><RichText text={row.text} documentId={documentId} answer /></div>;
    case 'reasoning': return <div className="reasoning">{row.text}</div>;
    case 'tool': return (
      <div className={`tool ${row.status}`}>
        {row.status === 'running' ? <LoaderCircle size={14} aria-hidden /> : row.status === 'error' ? <X size={14} aria-hidden /> : <Check size={14} aria-hidden />}
        <span>{humanizeToolName(row.toolName, row.args)}</span>
      </div>
    );
    case 'event': return <p className={row.level === 'error' ? 'error' : 'hint'}>{row.text}</p>;
  }
});

const NOT_SENT = 'Could not send your message.';

function Composer({ chat, agentId, onSend }: { chat: OpenChat; agentId: string; onSend: () => void }) {
  const [text, setText] = useDraft(`worker:${agentId}`);
  const latest = useRef(text);
  latest.current = text;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  async function send() {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true);
    setError('');
    setText('');
    onSend();
    try {
      await chat.send(message);
    } catch (failure) {
      // The next message may have been started already.
      setText(latest.current ? `${message}\n\n${latest.current}` : message);
      setError(failure instanceof SendError ? explainResult(failure.message, NOT_SENT) : explain(failure, NOT_SENT));
    }
    setSending(false);
  }

  return (
    <form className="screen-bottom" onSubmit={(event) => { event.preventDefault(); void send(); }}>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">
        <textarea value={text} onChange={(event) => setText(event.target.value)} data-autosave rows={2}
          onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void send(); }}
          aria-label="Message" placeholder="Message this worker…" />
        <button className="primary" disabled={sending || !text.trim()}>{sending ? 'Sending…' : 'Send'}</button>
      </div>
    </form>
  );
}

/** The Copilot cloud agent works on GitHub, so that is where to follow up. */
function CloudAgent({ worker }: { worker: AgentListAllItem }) {
  const { client } = useWhim();
  const [job, setJob] = useState<CloudJobPollResult>();
  useEffect(() => {
    client.invoke('agent:cloud-status', worker.agentId).then(setJob)
      .catch((error) => console.warn('[web] Cloud agent status could not be loaded:', error));
  }, [client, worker]);
  const url = job?.pullRequest?.url ?? job?.url ?? '';
  return (
    <div className="scroll">
      <RichText text={worker.summary} answer />
      <p className="hint">This worker runs on GitHub. Follow up on it there.</p>
      {url.startsWith('https://') && (
        <a href={url} target="_blank" rel="noopener noreferrer">{job?.pullRequest ? 'Open pull request' : 'Open on GitHub'}</a>
      )}
    </div>
  );
}
