import { describe, it, expect, vi, afterEach } from 'vitest';
import { webFetchHandler as fetchPage } from './web-fetch';

const hosts: Record<string, string> = { 'router.home': '192.168.1.1', localhost: '127.0.0.1' };
vi.mock('dns/promises', () => ({
  lookup: async (host: string) => [{ address: hosts[host] ?? (/^[\d.]+$|:/.test(host) ? host : '93.184.215.14') }],
}));

const mayFetchLocally = vi.fn(async (_url: string) => false);
const webFetchHandler = (args: Parameters<typeof fetchPage>[0]) => fetchPage(args, mayFetchLocally);

const originalFetch = globalThis.fetch;

function mockFetch({ ok, body = '', status = ok ? 200 : 500, statusText = 'OK', headers }: {
  ok: boolean; status?: number; statusText?: string; headers?: Record<string, string>; body?: string;
}) {
  globalThis.fetch = vi.fn().mockResolvedValue(new Response(body, { status, statusText, headers }));
}

describe('webFetchHandler', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns error for missing url', async () => {
    const result = await webFetchHandler({ url: '' });
    expect(result).toContain('Error');
  });

  it('returns error for invalid url', async () => {
    const result = await webFetchHandler({ url: 'not-a-url' });
    expect(result).toContain('Error: Invalid URL');
  });

  it('rejects non-http protocols', async () => {
    const result = await webFetchHandler({ url: 'ftp://example.com/file' });
    expect(result).toContain('Only http and https');
  });

  it('fetches plain text successfully', async () => {
    mockFetch({
      ok: true,
      headers: { 'content-type': 'text/plain' },
      body: 'Hello, world!',
    });

    const result = await webFetchHandler({ url: 'https://example.com/test.txt' });
    expect(result).toBe('Hello, world!');
  });

  it('extracts readable content from HTML', async () => {
    const html = `
      <html>
        <head><title>Test Page</title></head>
        <body>
          <nav>Navigation stuff</nav>
          <article>
            <h1>Test Page</h1>
            <p>This is the main content of the page with enough text to be considered readable content by the Readability algorithm. We need several sentences to make this work properly.</p>
            <p>Here is another paragraph with more content to help the algorithm identify this as the main article content of the page.</p>
            <p>And a third paragraph because Readability needs a certain amount of text to properly identify the main content area of the page.</p>
          </article>
          <footer>Footer stuff</footer>
        </body>
      </html>
    `;
    mockFetch({
      ok: true,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: html,
    });

    const result = await webFetchHandler({ url: 'https://example.com' });
    expect(result).toContain('main content');
    // Should not contain raw HTML tags
    expect(result).not.toContain('<article>');
  });

  it('returns raw HTML when raw=true', async () => {
    const html = '<html><body><p>Hello</p></body></html>';
    mockFetch({
      ok: true,
      headers: { 'content-type': 'text/html' },
      body: html,
    });

    const result = await webFetchHandler({ url: 'https://example.com', raw: true });
    expect(result).toContain('<p>Hello</p>');
  });

  it('truncates long responses', async () => {
    const longText = 'a'.repeat(1000);
    mockFetch({
      ok: true,
      headers: { 'content-type': 'text/plain' },
      body: longText,
    });

    const result = await webFetchHandler({ url: 'https://example.com/big', maxLength: 100 });
    expect(result.length).toBeLessThanOrEqual(125); // 100 + truncation message
    expect(result).toContain('[Content truncated]');
  });

  it('handles HTTP errors', async () => {
    mockFetch({ ok: false, status: 404, statusText: 'Not Found' });

    const result = await webFetchHandler({ url: 'https://example.com/missing' });
    expect(result).toBe('Error: HTTP 404 Not Found');
  });

  it('handles fetch failures', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    const result = await webFetchHandler({ url: 'https://example.com' });
    expect(result).toContain('Error: Network error');
  });

  it('handles timeout (AbortError)', async () => {
    const abortErr = new DOMException('The operation was aborted', 'AbortError');
    globalThis.fetch = vi.fn().mockRejectedValue(abortErr);

    const result = await webFetchHandler({ url: 'https://example.com' });
    expect(result).toContain('timed out');
  });

  it('rejects responses that are too large', async () => {
    mockFetch({
      ok: true,
      headers: { 'content-type': 'text/plain', 'content-length': '10000000' },
      body: '',
    });

    const result = await webFetchHandler({ url: 'https://example.com/huge' });
    expect(result).toContain('too large');
  });

  it('stops reading a response that never ends', async () => {
    const cancel = vi.fn();
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(new ReadableStream({
      pull: controller => controller.enqueue(new Uint8Array(1024 * 1024)),
      cancel,
    })));

    expect(await webFetchHandler({ url: 'https://example.com/endless' })).toContain('too large');
    expect(cancel).toHaveBeenCalled();
  });

  it('times out when a server stops sending halfway', async () => {
    vi.useFakeTimers();
    try {
      globalThis.fetch = vi.fn(async (_url, init) => new Response(new ReadableStream({
        start: controller => {
          controller.enqueue(new TextEncoder().encode('half of it'));
          init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason));
        },
      })));
      const result = webFetchHandler({ url: 'https://example.com/stalled' });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await result).toContain('timed out');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    'http://localhost:3000/', 'http://router.home/', 'http://10.1.2.3/', 'http://169.254.169.254/latest/',
    'http://2130706433/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fe80::1]/',
  ])('asks before it opens %s', async url => {
    mockFetch({ ok: true, headers: { 'content-type': 'text/plain' }, body: 'private' });
    expect(await webFetchHandler({ url })).toMatch(/^Error: .*did not allow it/);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    mayFetchLocally.mockResolvedValueOnce(true);
    expect(await webFetchHandler({ url })).toBe('private');
  });

  it('follows redirects, but asks when one leads to the local network', async () => {
    const answers: Record<string, () => Response> = {
      'https://example.com/a': () => new Response(null, { status: 302, headers: { location: '/b' } }),
      'https://example.com/b': () => new Response('found', { headers: { 'content-type': 'text/plain' } }),
      'https://example.com/trap': () => new Response(null, { status: 302, headers: { location: 'http://router.home/admin' } }),
      'https://example.com/loop': () => new Response(null, { status: 302, headers: { location: '/loop' } }),
    };
    globalThis.fetch = vi.fn(async url => answers[String(url)]());
    expect(await webFetchHandler({ url: 'https://example.com/a' })).toBe('found');
    expect(await webFetchHandler({ url: 'https://example.com/trap' })).toContain('http://router.home/admin is on the user');
    expect(await webFetchHandler({ url: 'https://example.com/loop' })).toContain('Too many redirects');
  });

  it('caps maxLength at 100000', async () => {
    const text = 'x'.repeat(200_000);
    mockFetch({
      ok: true,
      headers: { 'content-type': 'text/plain' },
      body: text,
    });

    const result = await webFetchHandler({ url: 'https://example.com', maxLength: 999_999 });
    // Should be capped at 100000 + truncation suffix
    expect(result.length).toBeLessThanOrEqual(100_025);
  });
});
