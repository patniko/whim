import { formatDue } from '../../shared/due-date';
import type { AgentListAllItem } from '../../shared/ipc-contract';
import type { Space } from '../../shared/types';
import { documentTarget } from '../document-session';
import type { AgentPrompt } from '../state/agent-store';

export function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

/** A due date by calendar day, or as it was typed if whim couldn't place it. */
export function dueInfo(space: Pick<Space, 'due_at' | 'due_at_utc'>): { label: string; overdue: boolean } {
  return space.due_at_utc ? formatDue(space.due_at_utc) : { label: space.due_at ?? '', overdue: false };
}

export function basename(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : filePath;
}

export function humanizeToolName(toolName: string, args?: Record<string, unknown>): string {
  const fileName = typeof args?.path === 'string' ? basename(args.path) : '';

  if (toolName === 'report_intent' && typeof args?.intent === 'string') {
    return args.intent.slice(0, 80);
  }
  if (toolName === 'bash' && typeof args?.command === 'string') {
    const cmd = args.command;
    return cmd.length > 80 ? cmd.slice(0, 77) + '…' : cmd;
  }
  if (toolName === 'edit' && fileName) return `Editing ${fileName}`;
  if (toolName === 'create' && fileName) return `Creating ${fileName}`;
  if (toolName === 'view' && fileName) return `Reading ${fileName}`;

  const map: Record<string, string> = {
    bash: 'Running command',
    edit: 'Editing file',
    create: 'Creating file',
    view: 'Reading file',
    grep: 'Searching code',
    glob: 'Finding files',
    web_fetch: 'Fetching web page',
    web_search: 'Searching the web',
    sql: 'Running query',
  };
  return map[toolName] || toolName.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

const APPROVAL_LABELS: Record<string, string> = {
  shell: 'Run a command',
  write: 'Change a file',
  read: 'Read a file',
  url: 'Open a web address',
  mcp: 'Use a tool',
  'custom-tool': 'Use a tool',
  memory: 'Remember something',
};

/** What a worker wants to do, why, and exactly what it would run or touch. */
export function describeApproval(
  { permissionKind, intention, path, detail }: Extract<AgentPrompt, { kind: 'approval' }>['request'],
): { label: string; reason: string; detail: string } {
  return {
    label: APPROVAL_LABELS[permissionKind] ?? 'Do something that needs your permission',
    reason: intention ?? '',
    detail: detail || path || '',
  };
}

/** Where a worker's work is, in words. `knownTitle` is for workers main keeps no record of. */
export function workerPlace(
  agent: Pick<AgentListAllItem, 'source' | 'spaceId' | 'spaceTitle'>, knownTitle?: string,
): string {
  if (agent.source === 'cli') return 'Copilot CLI';
  const target = documentTarget(agent.spaceId);
  if (!target) return 'Workspace';
  const space = agent.spaceTitle ?? knownTitle ?? (agent.spaceTitle === null ? 'Deleted space' : 'Space');
  switch (target.kind) {
    case 'space': return space;
    case 'page': return `${space} › ${target.page}`;
    case 'skill': return `Skill: ${target.id}`;
    case 'file': return basename(target.filePath);
  }
}
