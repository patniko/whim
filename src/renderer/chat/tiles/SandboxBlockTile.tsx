import React from 'react';
import { Lock } from 'lucide-react';
import { isWebRemote } from '../../transport-mode';

type SandboxDecision = 'allow-once' | 'allow-for-session' | 'disable';

interface SandboxBlockTileProps {
  requestId: string;
  agentId: string;
  source: 'permission' | 'pre-tool' | 'post-tool-shell';
  kind: 'read' | 'write' | 'shell' | 'mcp' | 'url' | 'web-fetch';
  toolName?: string;
  target: string;
  intention?: string;
  allowedDecisions?: SandboxDecision[];
  layer?: string;
  personaHandle?: string;
  responded: boolean;
  /** Missing when the request ended without an answer. */
  decision?: SandboxDecision | 'deny';
  onResolve: (agentId: string, requestId: string, decision: SandboxDecision) => void;
  onEditSandboxConfig?: (personaHandle: string) => void;
}

const BLOCKED: Record<SandboxBlockTileProps['kind'], string> = {
  read: 'reading a file',
  write: 'changing a file',
  shell: 'a command',
  mcp: 'a connected tool',
  url: 'a web address',
  'web-fetch': 'a web address',
};

const OUTCOMES: Record<SandboxDecision | 'deny', string> = {
  'allow-once': '✓ Allowed once',
  'allow-for-session': '✓ Allowed for this worker',
  'disable': '✓ Sandbox turned off',
  'deny': '✗ Blocked',
};

/** The choices whim offers here. Turning a sandbox off is refused to browsers, so they aren't shown it. */
export function sandboxDecisions(allowed?: SandboxDecision[]): SandboxDecision[] {
  const decisions = allowed ?? ['allow-once', 'allow-for-session', 'disable'];
  return isWebRemote() ? decisions.filter(decision => decision !== 'disable') : decisions;
}

/** Asks what to do about something the sandbox stopped, with the same choices as the worker's card. */
export function SandboxBlockTile({
  requestId,
  agentId,
  source,
  kind,
  toolName,
  target,
  intention,
  allowedDecisions,
  layer,
  personaHandle,
  responded,
  decision,
  onResolve,
  onEditSandboxConfig,
}: SandboxBlockTileProps): React.ReactElement {
  // Here the command has already run and failed, so the choice is whether to run it again without the sandbox.
  const afterTheFact = source === 'post-tool-shell';
  const labels: Record<SandboxDecision, string> = {
    'allow-once': 'Allow once',
    'allow-for-session': 'Allow for this worker',
    'disable': afterTheFact ? 'Turn off sandbox and retry' : 'Turn off sandbox',
  };
  const layerLabel = layer && `Enforced by: ${layer.startsWith('mxc') ? 'MXC' : 'host'} (${layer})`;

  return (
    <div className={`chat-sandbox-block agent-card-sandbox-block ${responded ? 'responded' : ''}`} role="group" aria-label="Sandbox request">
      <div className="sandbox-block-header">
        <Lock className="sandbox-block-icon" size={16} aria-hidden />
        <div className="sandbox-block-info">
          <span className="sandbox-block-title">
            {afterTheFact ? 'The sandbox may have stopped this command' : `The sandbox blocked ${BLOCKED[kind]}`}
          </span>
          {personaHandle ? <span className="sandbox-block-persona">@{personaHandle}</span> : null}
          {layerLabel ? <span className="sandbox-block-layer">{layerLabel}</span> : null}
        </div>
      </div>
      <div className="sandbox-block-body">
        {intention ? <div className="sandbox-block-intention">{intention}</div> : null}
        <div className="sandbox-block-target">{toolName ? `${toolName}: ` : ''}{target}</div>
      </div>
      {responded ? (
        <div className="sandbox-block-resolved">{decision ? OUTCOMES[decision] : 'Not answered'}</div>
      ) : (
        <div className="sandbox-block-actions">
          {sandboxDecisions(allowedDecisions).map(choice => (
            <button key={choice} type="button" className="sandbox-block-btn" onClick={() => onResolve(agentId, requestId, choice)}>
              {labels[choice]}
            </button>
          ))}
          {afterTheFact ? (
            <button type="button" className="sandbox-block-btn" onClick={() => onResolve(agentId, requestId, 'allow-once')}>
              Ignore
            </button>
          ) : null}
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
