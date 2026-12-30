import React from 'react';
import { toolKind } from '../tool-names';

interface WorkingIndicatorProps {
  label: string;
  /** One-line preview of streaming thinking tokens */
  thinkingPreview?: string;
  /** One-line preview of streaming assistant tokens */
  outputPreview?: string;
  /** Name of the tool currently in flight (e.g. "bash", "view"), if any. */
  activeToolName?: string;
}

function friendlyToolName(name: string): string {
  if (name === 'web_fetch' || name === 'web_search') return 'searching the web';
  switch (toolKind(name)) {
    case 'shell': return 'running a command';
    case 'edit': return 'editing files';
    case 'read': return 'reading files';
    default: return name.replace(/[_-]+/g, ' ');
  }
}

export function WorkingIndicator({ label, thinkingPreview, outputPreview, activeToolName }: WorkingIndicatorProps) {
  const preview = outputPreview || thinkingPreview;
  const subLabel = activeToolName ? friendlyToolName(activeToolName) : undefined;

  return (
    <div className="chat-working-indicator">
      <span className="chat-working-pulse" aria-hidden="true">
        <span className="chat-working-pulse-core" />
        <span className="chat-working-pulse-ring" />
      </span>
      <span className="chat-working-label">
        {label}
        {subLabel && <span className="chat-working-sublabel"> · {subLabel}</span>}
      </span>
      {preview && (
        <span className="chat-working-preview" aria-hidden="true">
          <span className="chat-working-preview-text">{preview}</span>
        </span>
      )}
    </div>
  );
}
