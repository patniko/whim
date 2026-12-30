import React from 'react';
import { Cloud, FileText, Flame, Hourglass, Lock, MessageCircleQuestionMark, Smartphone, Trash2, TriangleAlert } from 'lucide-react';
import type { SandboxDecision } from '../../shared/chat-types';
import type { AgentListAllItem } from '../../shared/ipc-contract';
import { workerSummary } from '../chat/failure-text';
import { describeSandboxBlock, sandboxChoices } from '../chat/tiles/SandboxBlockTile';
import { getAPI } from '../ipc-client';
import { documentTarget, owningSpaceId } from '../document-session';
import { agentStore, type AgentPrompt, type AgentRemoteInfo, type AgentStep } from '../state/agent-store';
import { loadAgentsSnapshot } from '../state/ipc-bridge';
import { personaStore } from '../state/persona-store';
import { spaceStore } from '../state/space-store';
import { EmptyState, NotLoaded } from './EmptyState';
import { AgentStatusIcon, StepIcon } from './icons';
import { describeApproval, workerPlace } from './list-utils';
import { PageControls } from './PageControls';
import { RowButton } from './RowButton';
import { useStore } from './useStore';
import { VirtualRows } from './VirtualRows';

type PromptOf<K extends AgentPrompt['kind']> = Extract<AgentPrompt, { kind: K }>['request'];

export interface AgentsListActions {
  onOpen: (agent: AgentListAllItem) => void;
  onNew: () => void;
  onApprove: (agentId: string, requestId: string, approved: boolean) => void;
  onDelete: (agentId: string) => void;
  onOpenCanvas: (documentId: string) => void;
  onToggleYolo: (agentId: string, enabled: boolean) => void;
  onDisableSandbox: (agentId: string) => void;
  onToggleRemote: (agent: AgentListAllItem, remote: AgentRemoteInfo | undefined) => void;
  onResolveSandboxBlock: (agentId: string, requestId: string, decision: SandboxDecision) => void;
  /** Open the agent's settings at its sandbox section. */
  onEditSandbox: (personaHandle: string) => void;
}

const NO_PROMPTS: AgentPrompt[] = [];
const NO_STEPS: AgentStep[] = [];
/** Summaries that only repeat the status. */
const PLAIN_SUMMARIES = ['Completed', 'Failed', 'Starting…', ''];
const STATUS_WORDS: Record<AgentListAllItem['status'], string> = {
  running: 'Working', 'waiting-approval': 'Needs you', completed: 'Done', failed: 'Failed',
};

const WorkerCard = React.memo(function WorkerCard({ agent, place, steps, prompts, remote, emoji, actions }: {
  agent: AgentListAllItem;
  place: string;
  steps: AgentStep[];
  prompts: AgentPrompt[];
  remote: AgentRemoteInfo | undefined;
  emoji: string;
  actions: AgentsListActions;
}) {
  const status = prompts.length > 0 ? 'waiting-approval' : agent.status;
  const alive = agent.status === 'running' || agent.status === 'waiting-approval';
  const cloud = agent.source === 'cca';
  const hasCanvas = agent.source !== 'cli' && agent.spaceTitle !== null && documentTarget(agent.spaceId) !== null;
  const title = agent.selectedText || agent.summary || 'Worker';

  return (
    <div
      className={`agent-card agent-${status === 'waiting-approval' ? 'waiting' : status}`}
      data-row
      data-agent-id={agent.agentId}
      title={cloud ? 'Open the pull request on GitHub' : 'Open chat'}
      onClick={() => actions.onOpen(agent)}
    >
      <div className="agent-card-header">
        <span className="agent-card-icon" role="img" aria-label={STATUS_WORDS[status]}><AgentStatusIcon status={status} /></span>
        <span className="agent-card-name">{place}</span>
        {cloud ? <span className="agent-card-source"><Cloud size={12} aria-hidden /> Copilot cloud agent</span> : null}
        {alive ? (
          <span className="agent-card-switches">
            {agent.sandboxed ? <Lock className="on-success" size={13} role="img" aria-label="Sandbox is on" /> : null}
            {agent.yoloMode ? <Flame className="on-warning" size={13} role="img" aria-label="Yolo mode is on" /> : null}
            {remote?.enabled ? <Smartphone className="on-info" size={13} role="img" aria-label="Remote control is on" /> : null}
          </span>
        ) : null}
        {status === 'waiting-approval' ? <span className="session-badge agent-attention"><Hourglass size={11} aria-hidden /> needs you</span> : null}
        <div className="row-actions">
          {alive && agent.sandboxed ? (
            <RowButton icon={Lock} tone="success" pressed
              label="Sandbox is on. Turn it off for this worker" onClick={() => actions.onDisableSandbox(agent.agentId)} />
          ) : null}
          {alive ? (
            <RowButton icon={Flame} tone="warning" pressed={agent.yoloMode}
              label={agent.yoloMode ? 'Yolo mode is on: everything is approved. Turn it off' : 'Turn on yolo mode: approve everything automatically'}
              onClick={() => actions.onToggleYolo(agent.agentId, !agent.yoloMode)} />
          ) : null}
          {alive && agent.source === 'sdk' ? (
            <RowButton icon={Smartphone} tone="info" pressed={!!remote?.enabled}
              label={remote?.enabled ? 'Remote control is on. Show the link' : 'Turn on remote control'}
              onClick={() => actions.onToggleRemote(agent, remote)} />
          ) : null}
          {hasCanvas ? (
            <RowButton icon={FileText} label="Open canvas" onClick={() => actions.onOpenCanvas(agent.spaceId)} />
          ) : null}
          <RowButton icon={Trash2} tone="danger" label="Delete worker" onClick={() => actions.onDelete(agent.agentId)} />
        </div>
      </div>
      <button type="button" data-row-open className="row-open agent-card-title">
        {emoji ? <span className="agent-card-persona-emoji" aria-hidden="true">{emoji} </span> : null}
        {title.length > 80 ? `${title.slice(0, 77)}…` : title}
      </button>
      {agent.quotedText ? <div className="agent-card-snippet" title={agent.quotedText}>{agent.quotedText}</div> : null}
      {steps.length > 0 || agent.status === 'running' ? (
        <div className="agent-card-steps">
          {(steps.length > 0 ? steps : [{ toolCallId: '', label: agent.summary, status: 'running' as const }]).map((step, index) => (
            <React.Fragment key={step.toolCallId}>
              {index > 0 ? <div className="step-connector" /> : null}
              <div className="step-item">
                <StepIcon status={step.status} />
                <span className="step-label">{step.label}</span>
              </div>
            </React.Fragment>
          ))}
        </div>
      ) : null}
      {!alive && !PLAIN_SUMMARIES.includes(agent.summary) ? <div className="agent-card-summary">{workerSummary(agent)}</div> : null}
      {prompts.map(prompt => {
        switch (prompt.kind) {
          case 'approval': return <ApprovalPanel key={prompt.request.requestId} request={prompt.request} actions={actions} />;
          case 'question': return <QuestionPanel key={prompt.request.requestId} text={prompt.request.question} answer={() => actions.onOpen(agent)} />;
          case 'form': return <QuestionPanel key={prompt.request.requestId} text={prompt.request.message} answer={() => actions.onOpen(agent)} />;
          case 'blocked': return <SandboxBlockPanel key={prompt.request.requestId} block={prompt.request} actions={actions} />;
        }
      })}
    </div>
  );
});

function QuestionPanel({ text, answer }: { text: string; answer: () => void }): React.ReactElement {
  return (
    <div className="agent-card-approval" onClick={event => event.stopPropagation()}>
      <div className="approval-header">
        <MessageCircleQuestionMark className="approval-icon" size={16} aria-hidden />
        <div className="approval-info">
          <span className="approval-label">Question for you</span>
          <span className="approval-reason">{text}</span>
        </div>
      </div>
      <div className="approval-actions">
        <button type="button" className="approval-btn approve" onClick={answer}>Answer</button>
      </div>
    </div>
  );
}

function ApprovalPanel({ request, actions }: { request: PromptOf<'approval'>; actions: AgentsListActions }): React.ReactElement {
  const { label, reason, detail } = describeApproval(request);
  return (
    <div className="agent-card-approval" onClick={event => event.stopPropagation()}>
      <div className="approval-header">
        <TriangleAlert className="approval-icon" size={16} aria-hidden />
        <div className="approval-info">
          <span className="approval-label">Permission needed</span>
          <span className="approval-kind">{label}</span>
          {reason ? <span className="approval-reason">{reason}</span> : null}
          {detail ? <pre className="approval-detail" tabIndex={0}>{detail}</pre> : null}
        </div>
      </div>
      <div className="approval-actions">
        <button type="button" className="approval-btn approve"
          onClick={() => actions.onApprove(request.agentId, request.requestId, true)}>Approve</button>
        <button type="button" className="approval-btn deny"
          onClick={() => actions.onApprove(request.agentId, request.requestId, false)}>Deny</button>
      </div>
    </div>
  );
}

function SandboxBlockPanel({ block, actions }: { block: PromptOf<'blocked'>; actions: AgentsListActions }): React.ReactElement {
  return (
    <div className="agent-card-sandbox-block" onClick={event => event.stopPropagation()}>
      <div className="sandbox-block-header">
        <Lock className="sandbox-block-icon" size={16} aria-hidden />
        <div className="sandbox-block-info">
          <span className="sandbox-block-title">{describeSandboxBlock(block)}</span>
          {block.personaHandle ? <span className="sandbox-block-persona">@{block.personaHandle}</span> : null}
        </div>
      </div>
      <div className="sandbox-block-body">
        {block.intention ? <div className="sandbox-block-intention">{block.intention}</div> : null}
        <div className="sandbox-block-target">{block.target}</div>
      </div>
      <div className="sandbox-block-actions">
        {sandboxChoices(block).map(({ decision, label }) => (
          <button key={decision} type="button" className="sandbox-block-btn"
            onClick={() => actions.onResolveSandboxBlock(block.agentId, block.requestId, decision)}>{label}</button>
        ))}
        {block.personaHandle ? (
          <button type="button" className="sandbox-block-btn sandbox-block-btn-edit"
            title={`Change what @${block.personaHandle} may do. This applies to workers you start from now on.`}
            onClick={() => actions.onEditSandbox(block.personaHandle!)}>Edit sandbox settings</button>
        ) : null}
      </div>
    </div>
  );
}

export function AgentsList({ actions }: { actions: AgentsListActions }): React.ReactElement {
  const { activeSearchQuery: query } = useStore(spaceStore);
  const knownTitle = ({ spaceId }: AgentListAllItem): string | undefined =>
    spaceStore.getSpace(owningSpaceId(documentTarget(spaceId)) ?? '')?.description;
  const { agents, page, failed, prompts, steps, remoteState } = useStore(agentStore);
  const { personas } = useStore(personaStore);

  if (!page) {
    return <NotLoaded what="workers" failed={failed} retry={() => void loadAgentsSnapshot(getAPI(), { invalidate: true })} />;
  }
  return (
    <>
      {agents.length > 0 ? (
        <VirtualRows rows={agents} rowId={agent => agent.agentId} total={page.total} offset={page.offset} render={agent => (
          <WorkerCard
            agent={agent}
            place={workerPlace(agent, knownTitle(agent))}
            steps={steps.get(agent.agentId) ?? NO_STEPS}
            prompts={prompts.get(agent.agentId) ?? NO_PROMPTS}
            remote={remoteState.get(agent.agentId)}
            emoji={personas.find(({ handle }) => handle === agent.personaHandle)?.emoji ?? ''}
            actions={actions}
          />
        )} />
      ) : query ? (
        <EmptyState icon="🔍" title="No matching workers" text="Try a different search." />
      ) : (
        <EmptyState
          icon="⚡"
          title="No workers yet"
          text="Describe a job above and a worker will get on with it, or start one with nothing to do yet."
          cta={{ label: 'Start a worker', onClick: actions.onNew }}
        />
      )}
      <PageControls nextCursor={page.nextCursor} trail={page.trail} scope={query}
        load={cursor => loadAgentsSnapshot(getAPI(), { cursor })} />
    </>
  );
}
