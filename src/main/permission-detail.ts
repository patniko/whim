import type { PermissionRequest } from '@microsoft/copilot-sdk';

/** Longest description a prompt carries. */
const MAX_DETAIL_CHARS = 20_000;

/** Control and text-direction characters can make a command look like a different one. */
const DISGUISING_CHARACTERS = /(?![\t\n])\p{Cc}|[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

const json = (value: unknown) => value === undefined ? '' : JSON.stringify(value, null, 2);

function describe(request: PermissionRequest): string {
  switch (request.kind) {
    case 'shell':
      return request.fullCommandText;
    case 'write':
      return request.fileEdits?.map(({ before, after }) => {
        if (!after) return `Delete ${before?.path}`;
        return before && before.path !== after.path ? `${before.path} → ${after.path}` : after.path;
      }).join('\n') ?? request.fileName;
    case 'read':
      return request.path;
    case 'url':
      return request.redirectedFrom ? `${request.url}\nRedirected from ${request.redirectedFrom}` : request.url;
    case 'mcp':
      return [`${request.serverName} / ${request.toolName}`, json(request.args)].filter(Boolean).join('\n');
    case 'custom-tool':
      return [request.toolName, json(request.args)].filter(Boolean).join('\n');
    default: {
      const { kind: _kind, toolCallId: _toolCallId, ...rest } = request;
      return Object.entries(rest)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : json(value)}`)
        .join('\n');
    }
  }
}

/** Text that is safe to judge by reading it: nothing hidden, and any cut is stated. */
export function readableDetail(text: string): string {
  const detail = text.replace(/\r\n/g, '\n')
    .replace(DISGUISING_CHARACTERS, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return detail.length > MAX_DETAIL_CHARS
    ? `${detail.slice(0, MAX_DETAIL_CHARS)}\n… ${detail.length - MAX_DETAIL_CHARS} more characters are not shown.`
    : detail;
}

/**
 * Exactly what a permission request would do: the full command, URL, path, or
 * server, tool and arguments. Prompts and saved transcripts both show this.
 */
export function permissionDetail(request: PermissionRequest): string {
  return readableDetail(describe(request) ?? '');
}

/** The file a request is about, when it is about one. */
export function permissionPath(request: PermissionRequest): string | undefined {
  if (request.kind === 'read') return request.path;
  if (request.kind === 'write') return request.fileName;
  return undefined;
}

/** Whether a `permission.completed` result let the operation run. */
export function wasApproved(resultKind: string | undefined): boolean {
  return resultKind?.startsWith('approve') === true;
}
