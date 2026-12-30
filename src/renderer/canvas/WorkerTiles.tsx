import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Lock, Settings, X } from 'lucide-react';
import type { AgentListItem, AgentPendingInteractions } from '../../shared/ipc-contract';
import type { WhimAPI } from '../../shared/whim-api';
import { describePermission } from '../chat/tiles/ApprovalTile';
import { sandboxChoices } from '../chat/tiles/SandboxBlockTile';
import { isWebRemote } from '../transport-mode';
import { humanizeToolName } from '../views/list-utils';

declare const whimAPI: WhimAPI;

interface WorkerTilesProps {
  spaceId: string;
  selectedAgentId: string | null;
  /** Opens a worker's chat, or closes it when it is the open one. */
  onSelectAgent: (agentId: string) => void;
}

/** The last thing a worker started doing. */
interface Step {
  toolCallId: string;
  label: string;
  status: 'running' | 'done' | 'failed';
}

const STATUS: Record<AgentListItem['status'], { mark?: React.ReactElement; text: string }> = {
  running: { text: 'working' },
  'waiting-approval': { text: 'waiting for you' },
  completed: { mark: <Check size={13} strokeWidth={3} />, text: 'finished' },
  failed: { mark: <X size={13} strokeWidth={3} />, text: 'failed' },
};
const NO_PROMPTS: AgentPendingInteractions = { approvals: [], userInputs: [], elicitations: [], sandboxBlocks: [] };

const isActive = (agent: AgentListItem) => agent.status === 'running' || agent.status === 'waiting-approval';

/** Runs `load` once at a time. Asking again meanwhile runs it once more afterwards, so the last answer is never stale. */
function oneAtATime(load: () => Promise<void>): () => void {
  let running = false;
  let again = false;
  const run = async () => {
    running = true;
    do {
      again = false;
      try {
        await load();
      } catch (error) {
        console.warn('[canvas] Loading workers failed:', error);
      }
    } while (again);
    running = false;
  };
  return () => {
    if (running) again = true;
    else void run();
  };
}

export function WorkerTiles({ spaceId, selectedAgentId, onSelectAgent }: WorkerTilesProps) {
  const [agents, setAgents] = useState<AgentListItem[]>([]);
  const [prompts, setPrompts] = useState(NO_PROMPTS);
  const [steps, setSteps] = useState<ReadonlyMap<string, Step>>(new Map());
  const reload = useRef({ agents: () => {}, prompts: () => {} });

  useEffect(() => {
    let current = true;
    const loadAgents = oneAtATime(async () => {
      const found = await whimAPI.listAgents(spaceId);
      if (current) setAgents(found);
    });
    const loadPrompts = oneAtATime(async () => {
      const found = await whimAPI.getPendingInteractions();
      if (current) setPrompts(found);
    });
    reload.current = { agents: loadAgents, prompts: loadPrompts };
    const unsubscribe = [
      whimAPI.onAgentStatusChanged(loadAgents),
      whimAPI.onAgentCompleted(loadAgents),
      whimAPI.onAgentApprovalNeeded(loadPrompts),
      whimAPI.onAgentApprovalResolved(loadPrompts),
      whimAPI.onAgentUserInputRequested(loadPrompts),
      whimAPI.onAgentUserInputResolved(loadPrompts),
      whimAPI.onAgentElicitationRequested(loadPrompts),
      whimAPI.onAgentElicitationResolved(loadPrompts),
      whimAPI.onAgentSandboxBlocked(loadPrompts),
      whimAPI.onAgentSandboxResolved(loadPrompts),
    ];
    loadAgents();
    loadPrompts();
    return () => {
      current = false;
      unsubscribe.forEach(stop => stop());
    };
  }, [spaceId]);

  const activeIds = agents.filter(isActive).map(agent => agent.agentId).join('\n');
  useEffect(() => {
    const update = (agentId: string, toolCallId: string, change: (step: Step) => Step) => setSteps(current => {
      const step = current.get(agentId);
      return step?.toolCallId === toolCallId ? new Map(current).set(agentId, change(step)) : current;
    });
    const unsubscribe = activeIds.split('\n').filter(Boolean).map(agentId => whimAPI.onChatEvent(agentId, event => {
      if (event.type === 'tool.start') {
        const label = humanizeToolName(event.toolName, event.args);
        setSteps(current => new Map(current).set(agentId, { toolCallId: event.toolCallId, label, status: 'running' }));
      } else if (event.type === 'tool.progress' && event.message) {
        update(agentId, event.toolCallId, step => ({ ...step, label: event.message }));
      } else if (event.type === 'tool.complete') {
        update(agentId, event.toolCallId, step => ({ ...step, status: event.success ? 'done' : 'failed' }));
      }
    }));
    return () => unsubscribe.forEach(stop => stop());
  }, [activeIds]);

  /** Hides an answered prompt right away. If the answer didn't arrive, loading the prompts again brings it back. */
  const answer = useCallback((requestId: string, reply: () => Promise<unknown>) => {
    const open = <T extends { requestId: string }>(list: T[]) => list.filter(prompt => prompt.requestId !== requestId);
    setPrompts(current => ({ ...current, approvals: open(current.approvals), sandboxBlocks: open(current.sandboxBlocks) }));
    reply().catch(error => {
      console.error('[canvas] Answering a worker failed:', error);
      reload.current.prompts();
    });
  }, []);

  const remove = async (agentId: string) => {
    if (selectedAgentId === agentId) onSelectAgent(agentId);
    setAgents(current => current.filter(agent => agent.agentId !== agentId));
    try {
      await whimAPI.deleteAgentSession(agentId);
    } catch (error) {
      console.error('[canvas] Deleting a worker failed:', error);
      reload.current.agents();
    }
  };

  if (agents.length === 0) return null;

  return (
    <div className="canvas-worker-tiles" role="list" aria-label="Workers">
      {agents.map(agent => {
        const mine = <T extends { agentId: string }>(list: T[]) => list.filter(prompt => prompt.agentId === agent.agentId);
        const step = agent.status === 'running' ? steps.get(agent.agentId) : undefined;
        const [approval, ...moreApprovals] = mine(prompts.approvals);
        const what = approval && (approval.detail || approval.path || approval.intention);
        const hasQuestion = mine(prompts.userInputs).length + mine(prompts.elicitations).length > 0;
        const name = (agent.selectedText || agent.summary || 'Worker').slice(0, 120);
        const selected = selectedAgentId === agent.agentId;
        const status = STATUS[agent.status];

        return (
          <React.Fragment key={agent.agentId}>
            <div className={`worker-tile ${agent.status}${selected ? ' selected' : ''}`} role="listitem">
              <span className="worker-tile-status" aria-hidden="true">
                <span className={`worker-dot ${agent.status === 'waiting-approval' ? 'waiting' : agent.status}`}>{status.mark}</span>
              </span>
              <div className="worker-tile-content">
                <button type="button" className="worker-tile-task" aria-expanded={selected} title={name}
                  onClick={() => onSelectAgent(agent.agentId)}>
                  {name}<span className="chat-sr-only">, {status.text}</span>
                </button>
                {step && (
                  <div className="worker-tile-step">
                    <span className={`step-dot ${step.status}`} />
                    <span className="step-text">{step.label}</span>
                  </div>
                )}
                {hasQuestion && <div className="worker-tile-question">Has a question for you</div>}
                {approval && (
                  <div className="worker-tile-approval" role="group" aria-label="Permission request">
                    <span className="approval-desc">
                      {describePermission(approval.permissionKind)}{moreApprovals.length > 0 && ` (1 of ${moreApprovals.length + 1})`}
                    </span>
                    {what && <pre className="worker-tile-detail">{what}</pre>}
                    <div className="worker-tile-actions">
                      {[true, false].map(approved => (
                        <button key={String(approved)} type="button" className={`tile-approve-btn ${approved ? 'approve' : 'deny'}`}
                          onClick={() => answer(approval.requestId, () => whimAPI.approveAgent(agent.agentId, approval.requestId, approved))}>
                          {approved ? 'Approve' : 'Deny'}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              <button type="button" className="worker-tile-delete" title="Delete worker" aria-label={`Delete worker: ${name}`}
                onClick={() => void remove(agent.agentId)}>
                <X size={13} aria-hidden />
              </button>
            </div>
            {/* Beside the worker rather than inside it, so a few blocked commands don't make its tile huge. */}
            {mine(prompts.sandboxBlocks).map(block => (
              <div key={block.requestId} className="worker-tile-sandbox-incident" role="listitem"
                title={[block.intention, block.personaHandle && `Agent: @${block.personaHandle}`].filter(Boolean).join('\n') || undefined}>
                <div className="sandbox-incident-cmd-row">
                  <Lock className="sandbox-incident-lock" size={12} aria-hidden />
                  <pre className="worker-tile-detail">{block.target}</pre>
                </div>
                <div className="sandbox-incident-actions" role="group" aria-label="Sandbox request">
                  {sandboxChoices(block).map(({ decision, label }) => (
                    <button key={decision} type="button" className="sandbox-incident-btn"
                      onClick={() => answer(block.requestId, () => whimAPI.resolveSandboxBlock(agent.agentId, block.requestId, decision))}>
                      {label}
                    </button>
                  ))}
                  {block.personaHandle && !isWebRemote() && (
                    <button type="button" className="sandbox-incident-btn" title="Edit sandbox settings" aria-label="Edit sandbox settings"
                      onClick={() => whimAPI.openPersonaSandboxEditor(block.personaHandle!)}>
                      <Settings size={12} aria-hidden />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </React.Fragment>
        );
      })}
    </div>
  );
}
