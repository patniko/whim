import React from 'react';
import { Lock } from 'lucide-react';
import type { SandboxBlock, SandboxDecision } from '../../../shared/chat-types';
import { isWebRemote } from '../../transport-mode';

interface SandboxBlockTileProps extends SandboxBlock {
  requestId: string;
  agentId: string;
  responded: boolean;
  /** Missing when the request ended without an answer. */
  decision?: SandboxDecision;
  onResolve: (agentId: string, requestId: string, decision: SandboxDecision) => void;
  onEditSandboxConfig?: (personaHandle: string) => void;
}

const BLOCKED: Record<SandboxBlock['kind'], string> = {
  read: 'reading a file',
  write: 'changing a file',
  shell: 'a command',
  mcp: 'a connected tool',
  url: 'a web address',
};

const CHOICES: Record<SandboxDecision, string> = {
  'allow-once': 'Allow once',
  'allow-for-session': 'Allow for this worker',
  'disable': 'Turn off sandbox',
  'deny': "Don't allow",
};

const OUTCOMES: Record<SandboxDecision, string> = {
  'allow-once': '✓ Allowed once',
  'allow-for-session': '✓ Allowed for this worker',
  'disable': '✓ Sandbox turned off',
  'deny': '✗ Not allowed',
};

/** What happened, as a title for the request. */
export function describeSandboxBlock({ kind }: Pick<SandboxBlock, 'kind'>): string {
  return `The sandbox blocked ${BLOCKED[kind]}`;
}

/** The answers to offer, with their labels. Turning a sandbox off is refused to browsers, so they aren't shown it. */
export function sandboxChoices({ allowedDecisions = [] }: SandboxBlock): Array<{ decision: SandboxDecision; label: string }> {
  return allowedDecisions.filter(decision => decision !== 'disable' || !isWebRemote())
    .map(decision => ({ decision, label: CHOICES[decision] }));
}

/** Asks what to do about something the sandbox stopped, with the same choices as the worker's card. */
export function SandboxBlockTile({
  requestId, agentId, responded, decision: chosen, onResolve, onEditSandboxConfig, ...block
}: SandboxBlockTileProps): React.ReactElement {
  const { target, intention, personaHandle } = block;
  return (
    <div className={`chat-sandbox-block agent-card-sandbox-block ${responded ? 'responded' : ''}`} role="group" aria-label="Sandbox request">
      <div className="sandbox-block-header">
        <Lock className="sandbox-block-icon" size={16} aria-hidden />
        <div className="sandbox-block-info">
          <span className="sandbox-block-title">{describeSandboxBlock(block)}</span>
          {personaHandle ? <span className="sandbox-block-persona">@{personaHandle}</span> : null}
        </div>
      </div>
      <div className="sandbox-block-body">
        {intention ? <div className="sandbox-block-intention">{intention}</div> : null}
        <div className="sandbox-block-target">{target}</div>
      </div>
      {responded ? (
        <div className="sandbox-block-resolved">{chosen ? OUTCOMES[chosen] : 'Not answered'}</div>
      ) : (
        <div className="sandbox-block-actions">
          {sandboxChoices(block).map(({ decision, label }) => (
            <button key={decision} type="button" className="sandbox-block-btn" onClick={() => onResolve(agentId, requestId, decision)}>
              {label}
            </button>
          ))}
          {personaHandle && onEditSandboxConfig ? (
            <button
              type="button"
              className="sandbox-block-btn"
              title={`Change what @${personaHandle} may do. This applies to workers you start from now on, not to this one.`}
              onClick={() => onEditSandboxConfig(personaHandle)}
            >
              Edit sandbox settings
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
