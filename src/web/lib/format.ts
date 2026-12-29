// Small pure formatting helpers for the phone client.

export function timeAgo(when: string | number): string {
  const time = new Date(when).getTime();
  if (Number.isNaN(time)) return '';
  const mins = Math.floor((Date.now() - time) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function basename(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : filePath;
}

export function humanizeToolName(toolName: string, args?: Record<string, unknown>): string {
  const fileName = typeof args?.path === 'string' ? basename(args.path) : '';
  if (toolName === 'report_intent' && typeof args?.intent === 'string') return args.intent.slice(0, 80);
  if (toolName === 'ask_user' && typeof args?.question === 'string') return `Asked: ${args.question}`;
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
  return map[toolName] || toolName.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

const STATUS_LABEL: Record<string, string> = {
  running: 'working',
  'waiting-approval': 'needs you',
  completed: 'done',
  failed: 'failed',
};

export function statusLabel(status: string): string {
  return STATUS_LABEL[status] || status;
}
