import React, { useState } from 'react';
import { workerSummary } from '../renderer/chat/failure-text';
import type { AgentListAllItem } from '../shared/ipc-contract';
import type { AgentPage } from '../shared/paging';
import { explain, explainResult } from './lib/explain';
import { statusLabel, timeAgo } from './lib/format';
import type { Prompt } from './lib/interactions';
import { useDraft } from './lib/use-draft';
import type { List } from './lib/use-list';
import { PromptCard } from './prompts';
import { Empty, Rows, useWhim } from './whim';

export const workerId = (worker: AgentListAllItem) => worker.agentId;
export const workerTitle = (worker: AgentListAllItem) => worker.selectedText || worker.summary || 'Worker';
export const isActive = (worker: AgentListAllItem) => worker.status === 'running' || worker.status === 'waiting-approval';

/** Who works on something, and where when that isn't on the user's computer. */
export function WorkerInfo({ worker }: { worker: AgentListAllItem }) {
  return (
    <>
      <span className={`status-dot ${worker.status}`} />
      <span>{statusLabel(worker.status)}</span>
      {worker.personaHandle && <span>@{worker.personaHandle}</span>}
      {worker.source === 'cca' ? <span>Copilot cloud agent</span> : worker.runLocation === 'cloud' && <span>cloud</span>}
    </>
  );
}

export function WorkersView({ list }: { list: List<AgentPage> }) {
  const { client, prompts } = useWhim();
  const [starting, setStarting] = useState(false);
  return (
    <Workers list={list} prompts={prompts}>
      {starting ? (
        <WorkerForm draft="worker" placeholder="What should be done?" onCancel={() => setStarting(false)}
          start={async (task, agent) => {
            const result = await client.invoke('agent:quick-launch', task, agent || undefined);
            if (!('error' in result)) {
              setStarting(false);
              list.refresh();
            }
            return result;
          }} />
      ) : <button onClick={() => setStarting(true)}>New worker</button>}
    </Workers>
  );
}

/** Workers. What they are waiting for comes first, then the way to start one. */
export function Workers({ list, prompts, children }: { list: List<AgentPage>; prompts: Prompt[]; children: React.ReactNode }) {
  const titleOf = ({ agentId }: Prompt) => {
    const worker = list.page?.items.find((item) => item.agentId === agentId);
    return worker ? workerTitle(worker) : 'Open worker';
  };
  return (
    <div className="stack">
      {prompts.map((prompt) => <PromptCard key={prompt.requestId} prompt={prompt} workerTitle={titleOf(prompt)} />)}
      {children}
      <Rows list={list} what="workers" rowId={workerId} render={(worker) => <WorkerCard worker={worker} onChanged={list.refresh} />}
        empty={<Empty title="No workers yet" detail="Start one to get something done for you." />} />
    </div>
  );
}

function WorkerCard({ worker, onChanged }: { worker: AgentListAllItem; onChanged: () => void }) {
  const { client, attempt, openWorker } = useWhim();
  const { agentId } = worker;
  const summary = workerSummary(worker);
  const title = workerTitle(worker);

  async function change(whatFailed: string, channel: 'agent:abort' | 'agent:delete-session') {
    await attempt(whatFailed, () => client.invoke(channel, agentId));
    onChanged();
  }

  return (
    <article className="card">
      <button className="plain" onClick={() => openWorker(agentId)}>
        <span className="title">{title}</span>
        {summary && summary !== title && <span className="summary">{summary}</span>}
        <span className="meta"><WorkerInfo worker={worker} /> {worker.createdAt && <span>{timeAgo(worker.createdAt)}</span>}</span>
      </button>
      <div className="actions end">
        {isActive(worker) && <button onClick={() => void change('Could not stop this worker.', 'agent:abort')}>Stop</button>}
        <button className="danger" onClick={() => {
          if (confirm('Delete this worker and its conversation?')) void change('Could not delete this worker.', 'agent:delete-session');
        }}>Delete</button>
      </div>
    </article>
  );
}

const FAILED = 'Could not start a worker.';

export function WorkerForm({ draft, placeholder, hint, start, onCancel }: {
  /** Keeps what was typed apart from other forms. */
  draft: string;
  placeholder: string;
  hint?: string;
  start: (task: string, agent: string) => Promise<{ agentId: string } | { error: string }>;
  onCancel?: () => void;
}) {
  const { agents } = useWhim();
  const [task, setTask] = useDraft(draft);
  const [agent, setAgent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await start(task.trim(), agent);
      if ('error' in result) setError(explainResult(result.error, FAILED));
      else setTask('');
    } catch (failure) {
      setError(explain(failure, FAILED));
    }
    setBusy(false);
  }

  return (
    <form className="card stack" onSubmit={submit}>
      <textarea value={task} onChange={(event) => setTask(event.target.value)} readOnly={busy} data-autosave rows={3}
        aria-label="Task" placeholder={placeholder} />
      {hint && <p className="hint">{hint}</p>}
      <div className="row">
        <select value={agent} onChange={(event) => setAgent(event.target.value)} aria-label="Agent">
          <option value="">Default agent</option>
          {agents.map(({ id, handle, runLocation }) => (
            <option key={id} value={handle}>@{handle}{runLocation === 'cca' ? ' (Copilot cloud agent)' : runLocation === 'cloud' ? ' (cloud)' : ''}</option>
          ))}
        </select>
        {onCancel && <button type="button" onClick={onCancel}>Cancel</button>}
        <button className="primary" disabled={busy || !task.trim()}>{busy ? 'Starting…' : 'Start'}</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
