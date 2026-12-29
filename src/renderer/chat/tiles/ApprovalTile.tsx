import React from 'react';
import { TriangleAlert } from 'lucide-react';

interface ApprovalTileProps {
  requestId: string;
  permissionKind: string;
  intention?: string;
  path?: string;
  /** Exactly what will happen: the full command, address, path, or tool call. */
  detail?: string;
  responded: boolean;
  /** Missing when the request ended without an answer. */
  approved?: boolean;
  onRespond: (requestId: string, approved: boolean) => void;
}

const KINDS: Record<string, string> = {
  shell: 'Run a command',
  write: 'Change a file',
  read: 'Read a file',
  url: 'Open a web address',
  mcp: 'Use a connected tool',
  'custom-tool': 'Use a whim tool',
  memory: 'Remember something',
  hook: 'Run a hook',
};

export function describePermission(kind: string): string {
  return KINDS[kind] ?? 'Do something that needs your permission';
}

export function ApprovalTile({ requestId, permissionKind, intention, path, detail, responded, approved, onRespond }: ApprovalTileProps) {
  const exact = detail || path;
  return (
    <div className={`chat-approval-tile ${responded ? 'responded' : 'pending'}`} role="group" aria-label="Permission request">
      <TriangleAlert className="approval-icon" size={16} aria-hidden />
      <div className="chat-approval-body">
        <div className="chat-approval-label">Permission needed</div>
        <div className="chat-approval-kind">{describePermission(permissionKind)}</div>
        {intention && intention !== exact && <div className="chat-approval-intention">{intention}</div>}
        {exact && <pre className="chat-approval-detail">{exact}</pre>}
        {responded ? (
          <div className={`chat-approval-result ${approved ? 'approved' : approved === false ? 'denied' : ''}`}>
            {approved ? '✓ Approved' : approved === false ? '✗ Denied' : 'Not answered'}
          </div>
        ) : (
          <div className="chat-approval-actions">
            <button type="button" className="chat-approval-btn approve" onClick={() => onRespond(requestId, true)}>
              Approve
            </button>
            <button type="button" className="chat-approval-btn deny" onClick={() => onRespond(requestId, false)}>
              Deny
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
