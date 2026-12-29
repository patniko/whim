import * as fs from 'fs';
import * as path from 'path';
import type { AppConfig, CustomMcpServer, CliToolDefinition } from './config';
import { expandHome } from './home-path';
import { normalizeHostname } from './web/hosts';
import { normalizeBindSelections } from './web/interfaces';
import { readCustomCertificate } from './web/tls';
import { DEFAULT_SANDBOX_POLICY, type SandboxPolicy, type WebRemoteConfigError } from '../shared/ipc-contract';

/** Split at spaces the way a shell would, honouring quotes. */
function splitWords(text: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    // On Windows a backslash separates folders, so it can't also escape a space.
    const escapes = char === '\\' && (quote ? quote === '"' && text[i + 1] === '"' : process.platform !== 'win32');
    if (escapes && i + 1 < text.length) word = (word ?? '') + text[++i];
    else if (quote ? char === quote : char === '"' || char === "'") {
      quote = quote ? '' : char;
      word ??= '';
    } else if (!quote && /\s/.test(char)) {
      if (word !== null) words.push(expandHome(word));
      word = null;
    } else word = (word ?? '') + char;
  }
  if (word !== null) words.push(expandHome(word));
  return words;
}

function isFile(target: string): boolean {
  try {
    return path.isAbsolute(target) && fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * Split a command line as typed into the program and its arguments, which is
 * how a server is started. A path that contains spaces needs no quotes: the
 * longest leading part that names a file is the program.
 */
function splitCommandLine(line: string): { command: string; args: string[] } {
  for (let end = line.length; end > 0; end = line.lastIndexOf(' ', end - 1)) {
    const program = expandHome(line.slice(0, end));
    if (isFile(program)) return { command: program, args: splitWords(line.slice(end)) };
  }
  const [command = '', ...args] = splitWords(line);
  return { command, args };
}

export function validateMcpServers(servers: unknown): CustomMcpServer[] | { error: string } {
  if (!Array.isArray(servers)) return { error: 'invalid payload' };

  const validated: CustomMcpServer[] = [];
  const seen = new Set<string>();

  for (const s of servers) {
    if (!s || typeof s !== 'object') continue;
    const raw = s as Record<string, unknown>;

    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const type = typeof raw.type === 'string' && ['stdio', 'http', 'sse'].includes(raw.type) ? raw.type as 'stdio' | 'http' | 'sse' : 'stdio';
    const command = typeof raw.command === 'string' ? raw.command.trim() : undefined;
    const args = Array.isArray(raw.args) ? raw.args.filter((a: unknown) => typeof a === 'string') as string[] : [];
    const url = typeof raw.url === 'string' ? raw.url.trim() : undefined;
    const tools = Array.isArray(raw.tools) ? raw.tools.filter((t: unknown) => typeof t === 'string') as string[] : ['*'];

    if (!name) continue;
    if (seen.has(name)) continue;
    seen.add(name);

    // The form has one field for the whole command line.
    const program = command && args.length === 0 ? splitCommandLine(command) : { command, args };
    if (type === 'stdio' && !program.command) continue;
    if ((type === 'http' || type === 'sse') && !url) continue;

    validated.push({ name, type, ...program, url, tools });
  }

  return validated;
}

export function validateCliTools(tools: unknown): CliToolDefinition[] | { error: string } {
  if (!Array.isArray(tools)) return { error: 'invalid payload' };

  const validated: CliToolDefinition[] = [];
  const seen = new Set<string>();

  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const raw = t as Record<string, unknown>;

    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 500) : '';

    if (!name || !description) continue;
    if (seen.has(name)) continue;
    seen.add(name);

    validated.push({ name, description });
  }

  return validated;
}

/** Thrown for a value the user has to correct; the message is shown beside the field. */
class RefusedValue extends Error {}

const MAX_PATH_LIST_ITEMS = 64;

function folderList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const folders = raw.filter((item) => typeof item === 'string').map((item) => expandHome(item.trim())).filter(Boolean);
  // A relative path would name a different folder for every agent, so a rule
  // written that way would silently protect nothing.
  const relative = folders.find((folder) => !path.isAbsolute(folder));
  if (relative) throw new RefusedValue(`Enter the full path for "${relative}", starting from ${process.platform === 'win32' ? 'the drive letter' : '/ or ~'}.`);
  return [...new Set(folders)].slice(0, MAX_PATH_LIST_ITEMS);
}

/**
 * Validate and normalize a SandboxPolicy. Unknown fields are dropped; missing
 * fields fall back to DEFAULT_SANDBOX_POLICY.
 */
export function validateSandboxPolicy(raw: unknown): SandboxPolicy | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'invalid payload' };
  const r = raw as Record<string, unknown>;
  const flag = (key: 'scopeToSpaceFolder' | 'allowMcpServers' | 'allowWebFetch' | 'allowOutbound' | 'allowLocalNetwork') => {
    const value = r[key];
    return typeof value === 'boolean' ? value : DEFAULT_SANDBOX_POLICY[key];
  };
  try {
    return {
      scopeToSpaceFolder: flag('scopeToSpaceFolder'),
      extraReadwritePaths: folderList(r.extraReadwritePaths),
      extraReadonlyPaths: folderList(r.extraReadonlyPaths),
      extraDeniedPaths: folderList(r.extraDeniedPaths),
      allowMcpServers: flag('allowMcpServers'),
      allowWebFetch: flag('allowWebFetch'),
      allowOutbound: flag('allowOutbound'),
      allowLocalNetwork: flag('allowLocalNetwork'),
      enforcementMode: r.enforcementMode === 'mxc-only' ? 'mxc-only' : 'both',
    };
  } catch (err) {
    if (err instanceof RefusedValue) return { error: err.message };
    throw err;
  }
}

/** Check the whole remote web access form before any of it is stored. */
export function validateWebRemoteConfig(raw: unknown): Partial<AppConfig> | WebRemoteConfigError {
  const form = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;

  const port = Number(form.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { error: 'Choose a port between 1024 and 65535.', field: 'port' };
  }
  // A chosen interface that happens to be down right now is still a valid choice.
  if (!Array.isArray(form.selections) || form.selections.length === 0) {
    return { error: 'Choose at least one network.', field: 'interfaces' };
  }

  const certificate: Partial<AppConfig> = { webRemoteTlsMode: form.tlsMode === 'custom' ? 'custom' : 'auto' };
  if (certificate.webRemoteTlsMode === 'custom') {
    certificate.webRemoteTlsCertPath = expandHome(String(form.tlsCertPath ?? '').trim());
    certificate.webRemoteTlsKeyPath = expandHome(String(form.tlsKeyPath ?? '').trim());
    try {
      readCustomCertificate(certificate.webRemoteTlsCertPath, certificate.webRemoteTlsKeyPath);
    } catch (err) {
      return { error: (err as Error).message, field: 'certificate' };
    }
  }

  const hostnames: string[] = [];
  for (const entry of Array.isArray(form.allowedHosts) ? form.allowedHosts : []) {
    const hostname = normalizeHostname(String(entry));
    if (!hostname) {
      return { error: `"${entry}" is not a hostname. Enter only the name, such as whim.example.com.`, field: 'hostnames' };
    }
    hostnames.push(hostname);
  }

  return {
    webRemotePort: port,
    webRemoteBindSelections: normalizeBindSelections(form.selections),
    ...certificate,
    webRemoteAllowedHosts: [...new Set(hostnames)],
  };
}
