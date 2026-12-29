import { lookup } from 'dns/promises';
import { BlockList, isIPv6 } from 'net';
import { defineTool, type Tool } from '@microsoft/copilot-sdk';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';

interface WebFetchArgs {
  url: string;
  maxLength?: number;
  raw?: boolean;
}

const DEFAULT_MAX_LENGTH = 20_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 10;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB

/** Addresses of this computer, its network, and others that aren't on the public internet. */
const LOCAL = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3],
] as const) LOCAL.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) {
  LOCAL.addSubnet(network, prefix, 'ipv6');
}

async function isLocal({ hostname }: URL): Promise<boolean> {
  const addresses = await lookup(hostname.replace(/^\[|\]$/g, ''), { all: true });
  return addresses.some(({ address }) => LOCAL.check(address, isIPv6(address) ? 'ipv6' : 'ipv4'));
}

/**
 * Pages on the web are fetched without asking. `mayFetchLocally` decides about
 * the user's own computer and network, where a page an agent was led to could
 * find something that nobody else can reach.
 */
export function createWebFetchTool(mayFetchLocally: (url: string) => Promise<boolean>): Tool<WebFetchArgs> {
  return defineTool<WebFetchArgs>('web_fetch', { ...WEB_FETCH, handler: args => webFetchHandler(args, mayFetchLocally) });
}

const WEB_FETCH = {
  description:
    'Fetch a URL and return its content as text. For HTML pages, extracts the main readable content. ' +
    'Use this to retrieve information from the web.',
  parameters: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'The URL to fetch.',
      },
      maxLength: {
        type: 'number',
        description: `Maximum characters to return (default: ${DEFAULT_MAX_LENGTH}).`,
      },
      raw: {
        type: 'boolean',
        description: 'If true, return raw HTML instead of extracted text. Default: false.',
      },
    },
    required: ['url'],
  },
  overridesBuiltInTool: true,
  skipPermission: true,
};

export async function webFetchHandler(args: WebFetchArgs, mayFetchLocally: (url: string) => Promise<boolean>): Promise<string> {
  const { url, raw = false } = args;
  const maxLength = Math.min(args.maxLength ?? DEFAULT_MAX_LENGTH, 100_000);

  if (!url || typeof url !== 'string') {
    return 'Error: url is required.';
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `Error: Invalid URL: ${url}`;
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return `Error: Only http and https URLs are supported.`;
  }

  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    let response: Response;
    for (let redirects = 0; ; redirects++) {
      if (await isLocal(parsed) && !await mayFetchLocally(parsed.href)) {
        return `Error: ${parsed.href} is on the user's own computer or network, and they did not allow it.`;
      }
      // Time spent waiting for the user doesn't count.
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      response = await fetch(parsed, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; whim)',
          Accept: 'text/html, application/xhtml+xml, text/plain, */*',
        },
        redirect: 'manual',
      });
      const location = response.status >= 300 && response.status < 400 && response.headers.get('location');
      if (!location) break;
      if (redirects === MAX_REDIRECTS) return 'Error: Too many redirects.';
      await response.body?.cancel();
      parsed = new URL(location, parsed);
      if (!['http:', 'https:'].includes(parsed.protocol)) return 'Error: Only http and https URLs are supported.';
    }

    if (!response.ok) {
      return `Error: HTTP ${response.status} ${response.statusText}`;
    }

    const contentType = response.headers.get('content-type') || '';
    const body = await readBody(response);

    // Non-HTML: return as-is (truncated)
    const isHtml = contentType.includes('html');
    if (!isHtml || raw) {
      return truncate(body, maxLength);
    }

    // HTML: extract readable content
    return extractReadableContent(body, url, maxLength);
  } catch (err: any) {
    if (err.name === 'AbortError') {
      return `Error: Request timed out after ${FETCH_TIMEOUT_MS / 1000}s.`;
    }
    return `Error: ${err.message || 'Failed to fetch URL'}`;
  } finally {
    clearTimeout(timeout);
  }
}

/** Read a response as text, stopping once it grows past the limit whatever its headers claim. */
async function readBody(response: Response): Promise<string> {
  const tooLarge = () => new Error(`Response too large. Max ${MAX_RESPONSE_BYTES} bytes.`);
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw tooLarge();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) throw tooLarge();
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function extractReadableContent(html: string, url: string, maxLength: number): string {
  try {
    const { document } = parseHTML(html);
    const reader = new Readability(document as any, { charThreshold: 0 });
    const article = reader.parse();

    if (article && article.textContent) {
      const title = article.title ? `# ${article.title}\n\n` : '';
      const content = article.textContent.replace(/\n{3,}/g, '\n\n').trim();
      return truncate(`${title}${content}`, maxLength);
    }
  } catch {
    // Fall through to basic extraction
  }

  // Fallback: strip tags
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return truncate(text, maxLength);
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength) + '\n\n[Content truncated]';
}
