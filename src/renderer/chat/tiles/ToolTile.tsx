import React, { useState } from 'react';
import { toolKind } from '../tool-names';
import { parseUnifiedDiff, DiffViewer } from './DiffViewer';

interface ToolTileProps {
  toolName: string;
  /** Usually an object, but some tools take one block of text. */
  args: Record<string, unknown> | string;
  result?: string;
  completed: boolean;
  /** Missing on a completed call that was cut off. */
  success?: boolean;
  error?: string;
}

const PREVIEW_LINES = 10;
const BORDERS = { shell: 'border-green', edit: 'border-blue', read: 'border-purple', other: 'border-gold' };

const errorIcon = <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="7" fill="var(--color-danger)"/><path d="M4.5 4.5L9.5 9.5M9.5 4.5L4.5 9.5" stroke="white" strokeWidth="1.5" strokeLinecap="round"/></svg>;
const successIcon = <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="7" fill="var(--color-success)"/><path d="M4 7.2L6 9.2L10 5" stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>;

function splitPath(path: string): { name: string; dir: string } {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return { name: parts.pop() || path, dir: parts.slice(-2).join('/') };
}

function firstText(args: Record<string, unknown>, ...keys: string[]): string {
  const value = keys.map(key => args[key]).find(Boolean);
  return value === undefined ? '' : String(value);
}

function describeArgs(args: Record<string, unknown>, separator: string, limit = Infinity): string {
  return Object.keys(args).filter(key => !key.startsWith('_')).map(key => {
    const value = args[key];
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, limit === Infinity ? 2 : 0) ?? '';
    return `${key}: ${text.length > limit ? `${text.slice(0, limit - 1)}…` : text}`;
  }).join(separator);
}

/** Text in a box that starts short. All of it is one click away. */
function Output({ text, changes = false }: { text: string; changes?: boolean }) {
  const [all, setAll] = useState(false);
  const lines = text.replace(/\n$/, '').split('\n');
  const short = lines.length > PREVIEW_LINES;
  const shown = all || !short ? lines : lines.slice(0, PREVIEW_LINES);
  return (
    <div className="chat-tool-output">
      <pre>{!changes ? shown.join('\n') : shown.map((line, index) => (
        <span key={index} className={line[0] === '+' ? 'diff-add' : line[0] === '-' ? 'diff-remove' : undefined}>{line}{'\n'}</span>
      ))}</pre>
      {short && (
        <button type="button" className="chat-tool-expand" onClick={() => setAll(!all)}>
          {all ? 'Show less' : `Show all ${lines.length} lines`}
        </button>
      )}
    </div>
  );
}

export function ToolTile({ toolName, args: rawArgs, result, completed, success, error }: ToolTileProps) {
  const [expanded, setExpanded] = useState(false);
  const kind = toolKind(toolName);
  const patch = typeof rawArgs === 'string' ? rawArgs : '';
  const args = typeof rawArgs === 'string' ? {} : rawArgs ?? {};
  const failed = completed && success === false;
  const status = !completed ? 'Running' : failed ? 'Failed' : success ? 'Done' : 'Stopped';

  const words = toolName.replace(/[_-]+/g, ' ');
  let title: React.ReactNode = (
    <span className="chat-tool-label">{kind === 'shell' ? toolName : words.charAt(0).toUpperCase() + words.slice(1)}</span>
  );
  let preview: React.ReactNode = null;
  // What the row can't show in one line, in the order it is read: what was asked, then what came back.
  let request = '';
  let answer: React.ReactNode = result ? <Output text={result} /> : null;

  if (kind === 'shell') {
    const command = firstText(args, 'command', 'cmd', 'script') || patch;
    if (command) preview = <span className="chat-tool-command">$ {command}</span>;
    if (command.length > 60 || command.includes('\n') || !result) request = command && `$ ${command}`;
  } else if (kind === 'edit' || kind === 'read') {
    const patched = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(match => match[1].trim());
    const path = patched[0] ?? firstText(args, 'path', 'file', 'file_path', 'filename');
    if (path) {
      const { name, dir } = splitPath(path);
      title = (
        <>
          <span className="chat-tool-filename">{name}</span>
          {dir && <span className="chat-tool-dir">{dir}</span>}
          {patched.length > 1 && <span className="chat-tool-action">and {patched.length - 1} more</span>}
          {kind === 'edit' && <span className="chat-tool-action">{completed ? 'edited' : 'editing'}</span>}
        </>
      );
    }
    const pattern = firstText(args, 'pattern', 'query');
    const diff = kind === 'edit' && result ? parseUnifiedDiff(result) : null;
    if (diff) {
      preview = (
        <span className="chat-tool-stats">
          {diff.added > 0 && <span className="stat-added">+{diff.added}</span>}
          {diff.removed > 0 && <span className="stat-removed">−{diff.removed}</span>}
        </span>
      );
      answer = <div className="chat-tool-diff"><DiffViewer parsed={diff} /></div>;
    } else if (pattern) {
      preview = <span className="chat-tool-summary">{pattern}</span>;
    } else if (kind === 'read' && result) {
      const count = result.replace(/\n$/, '').split('\n').length;
      preview = <span className="chat-tool-linecount">{count} line{count === 1 ? '' : 's'}</span>;
    }
    if (!diff) request = patch;
  } else if (toolName === 'report_intent') {
    title = <span className="chat-tool-label">{firstText(args, 'intent') || 'Updating…'}</span>;
    answer = null;
  } else {
    const summary = patch || describeArgs(args, ', ', 80);
    if (summary) preview = <span className="chat-tool-summary">{summary}</span>;
    const full = patch || describeArgs(args, '\n');
    if (full.length > 60 || full.includes('\n')) request = full;
  }

  const details = request || answer;
  const header = (
    <>
      <span className={`chat-tool-status ${!completed ? 'running' : failed ? 'error' : success ? 'success' : ''}`} aria-hidden="true">
        {!completed ? '●' : failed ? errorIcon : success ? successIcon : '–'}
      </span>
      <span className="chat-tool-title">{title}</span>
      {preview && <span className="chat-tool-preview">{preview}</span>}
      <span className={completed && success === undefined ? 'chat-tool-action' : 'chat-sr-only'}>{status}</span>
      {details && <span className={`chat-tool-chevron ${expanded ? 'expanded' : ''}`} aria-hidden="true">▸</span>}
    </>
  );

  return (
    <div className={`chat-tool-tile ${failed ? 'border-error' : BORDERS[kind]}`}>
      {details ? (
        <button type="button" className="chat-tool-header" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {header}
        </button>
      ) : <div className="chat-tool-header">{header}</div>}
      {expanded && request && <Output text={request} changes={!!patch} />}
      {expanded && answer}
      {failed && error && <div className="chat-tool-error">{error}</div>}
    </div>
  );
}
