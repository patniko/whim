import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { WebSocket } from 'ws';

const TOKEN = 'test-token-0123456789';

const config = {
  webRemoteEnabled: true,
  webRemotePort: 0,
  webRemoteToken: TOKEN,
  webRemoteBindSelections: [{ kind: 'address', address: '127.0.0.1' }],
  webRemoteTlsMode: 'auto' as 'auto' | 'custom',
  webRemoteTlsCertPath: '',
  webRemoteTlsKeyPath: '',
  webRemoteAllowedHosts: [] as string[],
  webRemoteDevices: [] as unknown[],
  webRemoteLockouts: [] as unknown[],
  workspace: '/tmp/workspace',
};

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/whim-test' },
}));

vi.mock('../config', () => ({
  getConfig: () => config,
  getConfigValue: (key: string) => (config as Record<string, unknown>)[key],
  ensureWebRemoteToken: () => config.webRemoteToken,
  normalizeWebRemotePort: (value: unknown) => Number(value) || 0,
  setConfigValue: (key: string, value: unknown) => { (config as Record<string, unknown>)[key] = value; },
}));

vi.mock('./gateway', async () => {
  const actual = await vi.importActual<typeof import('./gateway')>('./gateway');
  return {
    GatewayError: actual.GatewayError,
    invokeWebRemoteCommand: vi.fn(async (channel: string) => ({ echoed: channel })),
  };
});

const space: { id: string; folder: string } | null = { id: 'sp1', folder: 'space-one' };

vi.mock('../storage', async () => ({
  ...(await import('../workspace')),
  ...(await import('../services/skill-schedule-store')),
  ...(await import('../canvas/artifact-store')),
  documentMatches: (await import('../storage-documents')).documentMatches,
  getStorageGeneration: () => 0,
  withWorkspaceContext: (run: () => unknown) => run(),
  withStorageGeneration: (_generation: number, run: () => unknown) => run(),

  isInitialized: () => true,
  getSpace: (id: string) => (space && space.id === id ? space : null),
}));

// `../workspace` is deliberately left real: the attachment route's containment
// and synthetic-id rules are the thing under test here, and a stubbed resolver
// would assert nothing about them.

vi.mock('qrcode', () => ({
  toDataURL: async () => 'data:image/png;base64,stub',
}));

import {
  auditLog,
  cacheControlFor,
  getWebRemoteState,
  listWebRemoteListeners,
  rateLimitPolicy,
  sessionStore,
  startWebRemoteServer,
  stopWebRemoteServer,
  syncWebRemoteServer,
} from './server';
import { invokeWebRemoteCommand } from './gateway';
import { mirrorRendererEvent } from './event-hub';
import { resolveTls } from './tls';

/** Tests bind on port 0, so read the ephemeral port back off the live server. */
function boundPort(): number {
  const listener = listWebRemoteListeners()[0];
  return (listener.server.address() as net.AddressInfo).port;
}

/** What a page loaded for the current workspace sends along with every command. */
function workspaceId(): string {
  return createHash('sha256').update(config.workspace).digest('hex').slice(0, 16);
}

let port = 0;

interface TestResponse {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  setCookie: string | undefined;
  json(): unknown;
}

/**
 * Raw http.request rather than fetch: fetch refuses to let a caller override
 * the Host header, which is exactly what the rebinding tests need to do.
 */
function request(
  path: string,
  init: { method?: string; headers?: Record<string, string>; host?: string; body?: string | Buffer } = {},
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: init.method ?? 'GET',
        headers: {
          ...(init.headers ?? {}),
          ...(init.host ? { Host: init.host } : {}),
        },
        // Node otherwise rewrites an explicitly supplied Host header.
        setHost: init.host === undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf-8');
          const setCookie = res.headers['set-cookie'];
          resolve({
            status: res.statusCode ?? 0,
            body,
            headers: res.headers,
            setCookie: Array.isArray(setCookie) ? setCookie[0] : setCookie,
            json: () => JSON.parse(body),
          });
        });
      },
    );
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

const JSON_HEADERS = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

function invoke(channel: string, args: unknown[] = [], headers: Record<string, string> = {}): Promise<TestResponse> {
  return request('/api/invoke', {
    method: 'POST',
    headers: { ...JSON_HEADERS, ...headers },
    body: JSON.stringify({ channel, args, workspace: workspaceId() }),
  });
}

/** Pair a browser and return its cookie. */
async function pair(headers: Record<string, string> = {}): Promise<string> {
  const res = await request('/api/session', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, ...headers } });
  return (res.setCookie ?? '').split(';')[0];
}

function openStream(headers: Record<string, string>): Promise<{ socket: WebSocket; messages: any[] }> {
  return new Promise((resolve, reject) => {
    const messages: any[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers });
    socket.on('message', (data) => {
      messages.push(JSON.parse(String(data)));
      resolve({ socket, messages });
    });
    socket.on('error', reject);
  });
}

function closed(socket: { once(event: 'close', listener: () => void): unknown }): Promise<void> {
  return new Promise((resolve) => { socket.once('close', resolve); });
}

/** Send bytes a browser never would, and collect whatever comes back until the connection ends. */
function rawExchange(text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let answer = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    socket.on('data', (chunk) => { answer += String(chunk); });
    socket.on('close', () => resolve(answer));
    socket.on('error', reject);
  });
}

/**
 * A real workspace on disk, so the attachment route resolves paths for real.
 * `spaces/space-one` holds the space's own files; `outside` stands in for
 * anywhere else on the machine.
 */
let workspaceRoot: string;
let outsideRoot: string;

function spaceDir(): string {
  return path.join(workspaceRoot, 'space-one');
}

beforeEach(async () => {
  workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whim-web-ws-')));
  outsideRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whim-web-out-')));
  fs.mkdirSync(path.join(spaceDir(), 'assets'), { recursive: true });
  fs.writeFileSync(path.join(spaceDir(), 'assets', 'a.png'), 'pixels');
  fs.writeFileSync(path.join(spaceDir(), 'canvas.md'), '# notes');
  fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'classified');
  config.workspace = workspaceRoot;

  config.webRemotePort = 0;
  config.webRemoteEnabled = true;
  config.webRemoteTlsMode = 'auto';
  config.webRemoteDevices = [];
  config.webRemoteLockouts = [];
  config.webRemoteBindSelections = [{ kind: 'address', address: '127.0.0.1' }];
  vi.mocked(invokeWebRemoteCommand).mockClear();
  await startWebRemoteServer();
  port = boundPort();
});

afterEach(async () => {
  await stopWebRemoteServer();
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
  fs.rmSync(outsideRoot, { recursive: true, force: true });
});

describe('web remote server', () => {
  describe('authentication', () => {
    it('rejects an API request with no token', async () => {
      const res = await request('/api/health');
      expect(res.status).toBe(401);
    });

    it('rejects an API request with a wrong token', async () => {
      const res = await request('/api/health', { headers: { Authorization: 'Bearer nope' } });
      expect(res.status).toBe(401);
    });

    it('accepts a bearer token', async () => {
      const res = await request('/api/health', { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({ ok: true, result: { running: true } });
    });

    it('accepts a query-string token', async () => {
      const res = await request(`/api/health?token=${TOKEN}`);
      expect(res.status).toBe(200);
    });
  });

  describe('host allowlist', () => {
    it('allows a bound address', async () => {
      const res = await request(`/api/health?token=${TOKEN}`, { host: `127.0.0.1:${port}` });
      expect(res.status).toBe(200);
    });

    it('allows localhost', async () => {
      const res = await request(`/api/health?token=${TOKEN}`, { host: `localhost:${port}` });
      expect(res.status).toBe(200);
    });

    it('rejects an arbitrary rebinding host, and does so before auth', async () => {
      const res = await request('/api/health', { host: 'evil.example.com' });
      expect(res.status).toBe(403);
    });

    it('rejects an unbound address, with no vendor-specific bypass', async () => {
      const res = await request(`/api/health?token=${TOKEN}`, { host: 'whim.example.ts.net' });
      expect(res.status).toBe(403);
    });
  });

  describe('/api/invoke', () => {
    it('refuses a draft from another workspace, and accepts it again once that workspace is back', async () => {
      const page = await request(`/api/health?token=${TOKEN}`);
      const body = JSON.stringify({
        channel: 'canvas:write', args: ['shared-id', 'old draft'], workspace: page.headers['x-whim-workspace'],
      });
      const save = () => request('/api/invoke', { method: 'POST', headers: JSON_HEADERS, body });

      config.workspace = outsideRoot;
      const refused = await save();
      expect(refused.status).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: 'workspace_changed' } });
      expect(invokeWebRemoteCommand).not.toHaveBeenCalled();

      // Restarting whim on the same workspace is no reason to reload either.
      config.workspace = workspaceRoot;
      await stopWebRemoteServer();
      await startWebRemoteServer();
      port = boundPort();
      expect((await save()).status).toBe(200);
    });
    it('rejects a non-object body', async () => {
      const res = await request('/api/invoke', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([1, 2, 3]),
      });
      expect(res.status).toBe(400);
    });

    it('rejects a missing channel', async () => {
      const res = await request('/api/invoke', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ args: [] }),
      });
      expect(res.status).toBe(400);
    });

    it('dispatches an allowed channel to the gateway', async () => {
      const res = await invoke('spaces:list');
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({ ok: true, result: { echoed: 'spaces:list' } });
    });

    it('says which events an answer already includes, because the two travel separately', async () => {
      const { socket, messages } = await openStream({ Cookie: await pair() });
      vi.mocked(invokeWebRemoteCommand).mockImplementationOnce(async () => {
        mirrorRendererEvent('canvas:content-updated', { spaceId: 'sp1', content: 'saved' });
        return { success: true };
      });
      const res = await invoke('canvas:write');
      await vi.waitFor(() => expect(messages.at(-1)).toMatchObject({ event: { payload: { content: 'saved' } } }));
      expect(res.headers['x-whim-sequence']).toBe(String(messages.at(-1).event.seq));
      socket.terminate();
    });

    it('never offers a browser to turn a sandbox off', async () => {
      const { socket, messages } = await openStream({ Cookie: await pair() });
      const block = { agentId: 'a', requestId: 'r', allowedDecisions: ['allow-once', 'disable'] };
      mirrorRendererEvent('agent:sandbox-blocked', block);
      vi.mocked(invokeWebRemoteCommand).mockResolvedValueOnce({ sandboxBlocks: [block] });
      const res = await invoke('agent:pending-interactions');
      expect(res.json()).toMatchObject({ result: { sandboxBlocks: [{ allowedDecisions: ['allow-once'] }] } });
      await vi.waitFor(() => expect(messages.at(-1).event.payload.allowedDecisions).toEqual(['allow-once']));
      socket.terminate();
    });

    it('404s an unknown API path', async () => {
      const res = await request(`/api/nope?token=${TOKEN}`);
      expect(res.status).toBe(404);
    });

    /**
     * The cookie rides along automatically, so authentication says nothing
     * about who initiated the request. SameSite=Strict stops another *site*,
     * but a different port on this machine is the same site — and whim is
     * exactly the sort of thing that runs next to other local services.
     */
    it('rejects a cross-origin invoke, including from another port on this computer', async () => {
      for (const origin of ['http://evil.example', 'http://127.0.0.1:3000']) {
        const res = await invoke('spaces:list', [], { Origin: origin });
        expect(res.status).toBe(403);
        expect(res.json()).toMatchObject({ error: { code: 'origin_not_allowed' } });
      }
      expect((await invoke('spaces:list', [], { Origin: `http://127.0.0.1:${port}` })).status).toBe(200);
    });

    /**
     * text/plain is a "simple request": the browser sends it cross-origin
     * with no preflight. Requiring JSON takes that exemption away.
     */
    it('rejects a body that is not declared as JSON', async () => {
      const res = await request('/api/invoke', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'text/plain' },
        body: JSON.stringify({ channel: 'spaces:list', args: [], workspace: workspaceId() }),
      });
      expect(res.status).toBe(415);
    });

    // A browser that is still sending when the connection closes shows a
    // network error instead of the reason.
    it('explains that a request is too large, after reading all of it', async () => {
      const res = await request('/api/invoke', {
        method: 'POST', headers: JSON_HEADERS, body: Buffer.alloc(25 * 1024 * 1024 + 1, 'a'),
      });
      expect(res.status).toBe(413);
      expect(res.json()).toMatchObject({ error: { message: 'Too large. The limit is 25 MB.' } });
    });
  });

  describe('/api/upload', () => {
    function upload(channel: string, args: unknown[], body: Buffer, type = 'application/octet-stream') {
      const query = new URLSearchParams({ channel, args: JSON.stringify(args), workspace: workspaceId() });
      return request(`/api/upload?${query}`, {
        method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': type }, body,
      });
    }

    it('passes a pasted file on as bytes', async () => {
      const file = Buffer.alloc(2 * 1024 * 1024, 7);
      expect((await upload('canvas:paste-file', ['sp1', 'été.png'], file)).status).toBe(200);
      const [channel, args] = vi.mocked(invokeWebRemoteCommand).mock.calls[0];
      expect([channel, args.slice(0, 2)]).toEqual(['canvas:paste-file', ['sp1', 'été.png']]);
      expect(file.equals(args[2] as Buffer)).toBe(true);
    });

    it('passes a long recording on as samples', async () => {
      // Five minutes of speech at 16 kHz.
      const samples = new Float32Array(5 * 60 * 16_000).fill(0.25);
      expect((await upload('voice:transcribe', [], Buffer.from(samples.buffer))).status).toBe(200);
      const [audio] = vi.mocked(invokeWebRemoteCommand).mock.calls[0][1] as [Float32Array];
      expect(audio).toBeInstanceOf(Float32Array);
      expect([audio.length, audio[0], audio.at(-1)]).toEqual([samples.length, 0.25, 0.25]);
    });

    it('takes files only for commands that expect one, and only when asked for as bytes', async () => {
      expect((await upload('space:delete', [], Buffer.from('sp1'))).status).toBe(400);
      expect((await upload('canvas:paste-file', ['sp1', 'a.png'], Buffer.from('x'), 'text/plain')).status).toBe(415);
      expect(invokeWebRemoteCommand).not.toHaveBeenCalled();
    });
  });

  describe('static files', () => {
    /**
     * Serve a fixture web root rather than `dist/web`.
     *
     * These tests used to point at the real build output, which made them
     * depend on `npm run build` having already run. CI runs `npm test` first,
     * so all three /desktop cases failed there with a 404 that said nothing
     * about the routing they exist to check.
     *
     * What belongs here is what `server.ts` owns: that /desktop resolves with
     * and without a trailing slash, and that assets under it are reachable at
     * the absolute URLs boot.js injects. The *content* guarantees — no
     * relative asset URLs left, and app.js injected by boot.js rather than
     * referenced from the HTML — are asserted at build time by
     * `assertDesktopBundleSane` in scripts/build-renderer.js, which is where
     * they can actually fail the thing that produces them.
     */
    let webRoot: string;
    beforeEach(() => {
      webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-web-root-'));
      const desktop = path.join(webRoot, 'desktop');
      fs.mkdirSync(desktop, { recursive: true });
      fs.writeFileSync(
        path.join(desktop, 'index.html'),
        '<html><head><script src="/desktop/boot.js" defer></script></head><body></body></html>',
      );
      fs.writeFileSync(path.join(desktop, 'app.js'), '// renderer bundle');
      fs.writeFileSync(path.join(webRoot, 'index.html'), '<html></html>');
      process.env.WHIM_WEB_ROOT = webRoot;
    });
    afterEach(() => {
      delete process.env.WHIM_WEB_ROOT;
      // Windows keeps a short-lived lock on files the server just streamed, so
      // an immediate rmdir races the release and throws ENOTEMPTY. Retry, and
      // never let fixture teardown fail a test that already passed.
      try {
        fs.rmSync(webRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        /* the OS temp dir is cleaned up independently */
      }
    });

    it('rejects a path traversal attempt', async () => {
      const res = await request('/..%2f..%2f..%2fetc%2fpasswd');
      expect(res.status).toBe(403);
    });

    it('answers a malformed address instead of failing', async () => {
      expect((await request('/%E0%A4%A')).status).toBe(404);
      expect((await request('/desktop%00')).status).toBe(404);
      expect((await request('//[')).status).toBe(400);
    });

    it('rejects a non-GET method', async () => {
      const res = await request('/', { method: 'DELETE' });
      expect(res.status).toBe(405);
    });

    it('does not require a token for static files', async () => {
      const res = await request('/definitely-missing.js');
      expect(res.status).toBe(404);
    });

    it('serves the desktop interface at /desktop', async () => {
      const res = await request('/desktop/');
      expect(res.status).toBe(200);
      expect(res.body).toContain('<script src="/desktop/boot.js"');
    });

    it('serves the renderer bundle boot.js asks for', async () => {
      const res = await request('/desktop/app.js');
      expect(res.status).toBe(200);
    });

    it('resolves /desktop without a trailing slash', async () => {
      const res = await request('/desktop');
      expect(res.status).toBe(200);
    });
  });

  describe('sessions', () => {
    it('exchanges the bootstrap token for an HttpOnly session cookie', async () => {
      const res = await request('/api/session', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(200);
      expect(res.setCookie).toBeDefined();
      expect(res.setCookie).toContain('HttpOnly');
      expect(res.setCookie).toContain('SameSite=Strict');
      // Plain HTTP on loopback: a Secure cookie would simply be discarded.
      expect(res.setCookie).not.toContain('Secure');
    });

    it('authenticates subsequent requests with only the cookie', async () => {
      const issued = await request('/api/session', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const cookie = (issued.setCookie ?? '').split(';')[0];

      const res = await request('/api/health', { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
    });

    it('rejects a forged cookie', async () => {
      const res = await request('/api/health', { headers: { Cookie: 'whim_session=abc.forged' } });
      expect(res.status).toBe(401);
    });

    it('signing out revokes the device', async () => {
      const issued = await request('/api/session', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const cookie = (issued.setCookie ?? '').split(';')[0];

      const signOut = await request('/api/session', { method: 'DELETE', headers: { Cookie: cookie } });
      expect(signOut.status).toBe(200);
      expect(signOut.setCookie).toContain('Max-Age=0');

      const after = await request('/api/health', { headers: { Cookie: cookie } });
      expect(after.status).toBe(401);
    });

    /**
     * Re-opening the QR link on a browser that is already paired sends both
     * credentials at once. The authenticator prefers the cookie when it finds
     * one, so this arrived labelled as a cookie request and was refused with a
     * 403 the user could do nothing about, on an ordinary action. Pairing asks
     * for the token, and the token was right there.
     */
    it('re-pairs a browser that already holds a session cookie', async () => {
      const first = await request('/api/session', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const cookie = (first.setCookie ?? '').split(';')[0];

      const again = await request('/api/session', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, Cookie: cookie },
      });

      expect(again.status).toBe(200);
      expect(again.setCookie).toContain('HttpOnly');
      // It is the same browser, so the list of paired browsers doesn't grow.
      expect(sessionStore.list()).toHaveLength(1);
    });

    /**
     * The property that refusal exists for, and the one that has to survive
     * the fix: a stolen cookie must not mint a second, separately named
     * device, or revoking the device you knew about leaves the attacker
     * holding a credential you never saw.
     */
    it('refuses to mint a session for a cookie with no token behind it', async () => {
      const issued = await request('/api/session', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const cookie = (issued.setCookie ?? '').split(';')[0];

      const cloned = await request('/api/session', { method: 'POST', headers: { Cookie: cookie } });

      expect(cloned.status).toBe(403);
      expect((cloned.json() as { error: { code: string } }).error.code).toBe('pairing_required');
      expect(cloned.setCookie).toBeUndefined();
    });

    it('refuses to mint a session for a cookie presented with a wrong token', async () => {
      const issued = await request('/api/session', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const cookie = (issued.setCookie ?? '').split(';')[0];

      const cloned = await request('/api/session', {
        method: 'POST',
        headers: { Authorization: 'Bearer not-the-token', Cookie: cookie },
      });

      expect(cloned.status).toBe(403);
      expect(cloned.setCookie).toBeUndefined();
    });
  });

  describe('unwanted input', () => {
    it('keeps working when the browser also sends another app\'s malformed cookie', async () => {
      const cookie = await pair();
      const res = await request('/api/health', { headers: { Cookie: `other=100%; ${cookie}` } });
      expect(res.status).toBe(200);
    });

    // Each of these used to reject inside the upgrade handler, which left a
    // socket without an error handler. The reset that follows then ended whim.
    it('survives malformed WebSocket requests and connections that are cut off', async () => {
      const upgrade = (path: string, headers: string) =>
        `GET ${path} HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n`
        + `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${headers}\r\n\r\n`;
      expect(await rawExchange(upgrade('/api/events', 'Host: ['))).toContain('403');
      expect(await rawExchange(upgrade('//[', `Host: 127.0.0.1:${port}`))).toContain('404');
      expect(await rawExchange(upgrade('/api/events', `Host: 127.0.0.1:${port}\r\nCookie: other=100%`))).toContain('401');

      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => { /* expected */ });
      socket.write(upgrade('/api/events', 'Host: ['));
      socket.resetAndDestroy();
      await closed(socket);
      expect((await request(`/api/health?token=${TOKEN}`)).status).toBe(200);
    });

    it('locks out an address that keeps guessing, but not its paired browser, and remembers it', async () => {
      const cookie = await pair();
      for (let i = 0; i < 5; i += 1) await request('/api/health', { headers: { Authorization: 'Bearer guess' } });
      const withToken = () => request('/api/health', { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect((await withToken()).status).toBe(429);
      expect((await request('/api/health', { headers: { Cookie: cookie } })).status).toBe(200);

      await stopWebRemoteServer();
      await startWebRemoteServer();
      port = boundPort();
      expect((await withToken()).status).toBe(429);
      expect(config.webRemoteLockouts).toHaveLength(1);

      // The authenticator lives as long as the process; let the next test in.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 });
      try {
        expect((await withToken()).status).toBe(200);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('event stream', () => {
    it('ends when its browser is signed out, and leaves others connected', async () => {
      const lost = await openStream({ Cookie: await pair() });
      const kept = await openStream({ Cookie: await pair() });
      const [lostDevice] = sessionStore.list();

      sessionStore.revoke(lostDevice.id);
      await closed(lost.socket);
      mirrorRendererEvent('space:deleted', { spaceId: 'sp1' });
      await vi.waitFor(() => expect(kept.messages.at(-1)).toMatchObject({ event: { channel: 'space:deleted' } }));
      expect(lost.messages.some((message) => message.type === 'event')).toBe(false);
      kept.socket.terminate();
    });

    it('refuses a page on another port of this computer, which sends the same cookie', async () => {
      const Cookie = await pair();
      await expect(openStream({ Cookie, Origin: 'http://127.0.0.1:3000' })).rejects.toThrow('403');
      const own = await openStream({ Cookie, Origin: `http://127.0.0.1:${port}` });
      expect(own.messages[0]).toMatchObject({ type: 'hello', resyncRequired: true });
      own.socket.terminate();
    });

    it('is listed in recent activity', async () => {
      const { socket } = await openStream({ Cookie: await pair() });
      expect(auditLog.recent(1)[0]).toMatchObject({ path: '/api/events', status: 101, outcome: 'ok' });
      socket.terminate();
    });
  });

  describe('stopping', () => {
    // Quitting, updating and saving settings all wait for this.
    it('does not wait for open connections of any kind', async () => {
      const { socket: stream } = await openStream({ Cookie: await pair() });
      const idle = net.connect(port, '127.0.0.1');
      const halfSent = net.connect(port, '127.0.0.1', () => halfSent.write('POST /api/invoke HTTP/1.1\r\nHost: x\r\n'));
      for (const socket of [idle, halfSent]) socket.on('error', () => { /* expected */ });
      let answer!: (value: unknown) => void;
      vi.mocked(invokeWebRemoteCommand).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      const running = invoke('space:list').catch(() => 'cut off');
      await vi.waitFor(() => expect(invokeWebRemoteCommand).toHaveBeenCalled());

      const started = Date.now();
      await Promise.all([stopWebRemoteServer(), closed(stream), closed(idle), closed(halfSent)]);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(await running).toBe('cut off');
      answer(null);
    });

    it('does not wait for an unfinished HTTPS handshake', async () => {
      await stopWebRemoteServer();
      const { material } = await resolveTls({
        mode: 'auto', certPath: '', keyPath: '', addresses: [], extraHosts: [], loopbackOnly: false,
        cachePath: path.join(outsideRoot, 'tls.json'),
      });
      config.webRemoteTlsMode = 'custom';
      config.webRemoteTlsCertPath = path.join(outsideRoot, 'cert.pem');
      config.webRemoteTlsKeyPath = path.join(outsideRoot, 'key.pem');
      fs.writeFileSync(config.webRemoteTlsCertPath, material!.cert);
      fs.writeFileSync(config.webRemoteTlsKeyPath, material!.key);
      await startWebRemoteServer();
      port = boundPort();
      expect((await getWebRemoteState()).tls.active).toBe(true);

      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => { /* expected */ });
      await new Promise((resolve) => { socket.once('connect', resolve); });
      const started = Date.now();
      await Promise.all([stopWebRemoteServer(), closed(socket)]);
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    it('stays off when it is switched off while still starting', async () => {
      await stopWebRemoteServer();
      const starting = syncWebRemoteServer();
      config.webRemoteEnabled = false;
      await Promise.all([starting, syncWebRemoteServer()]);
      expect(listWebRemoteListeners()).toEqual([]);
    });
  });

  describe('security headers', () => {
    it('sends no-referrer so the bootstrap URL cannot leak to linked-out sites', async () => {
      const res = await request(`/api/health?token=${TOKEN}`);
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
    });

    it('does not claim HSTS while serving plain HTTP', async () => {
      const res = await request(`/api/health?token=${TOKEN}`);
      expect(res.headers['strict-transport-security']).toBeUndefined();
    });
  });

  describe('static caching', () => {
    // Served from src/web in tests, which is where __dirname/../../web resolves.
    it('revalidates index.html so a new bundle is always picked up', async () => {
      const res = await request('/index.html');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-cache');
    });

    it('caches content-hashed assets indefinitely and revalidates everything else', () => {
      expect(cacheControlFor('/dist/web/app.abcdef123456.js')).toBe('public, max-age=31536000, immutable');
      expect(cacheControlFor('/dist/web/styles.abcdef123456.css')).toBe('public, max-age=31536000, immutable');
      expect(cacheControlFor('/dist/web/app.js')).toBe('no-cache');
      expect(cacheControlFor('/dist/web/index.html')).toBe('no-cache');
    });

    it('answers a conditional request with 304', async () => {
      const first = await request('/index.html');
      const etag = first.headers.etag as string;
      expect(etag).toBeTruthy();

      const second = await request('/index.html', { headers: { 'If-None-Match': etag } });
      expect(second.status).toBe(304);
      expect(second.body).toBe('');
    });

    it('compresses text assets when the client accepts it', async () => {
      const res = await request('/index.html', { headers: { 'Accept-Encoding': 'gzip' } });
      expect(res.headers['content-encoding']).toBe('gzip');
      expect(res.headers.vary).toBe('Accept-Encoding');
    });

    it('sends identity when the client does not accept compression', async () => {
      const res = await request('/index.html', { headers: { 'Accept-Encoding': 'identity' } });
      expect(res.headers['content-encoding']).toBeUndefined();
    });
  });

  describe('state reporting', () => {
    it('stays on plain HTTP for a loopback-only bind, since localhost is already a secure context', async () => {
      const state = await getWebRemoteState();
      expect(state.tls.mode).toBe('auto');
      expect(state.tls.active).toBe(false);
      expect(state.urls).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:/)]);
    });

    it('offers no QR code for an address only this computer can open', async () => {
      expect((await getWebRemoteState()).qrDataUrl).toBeNull();
    });

    it('keeps trying when the port is taken, and says so', async () => {
      const other = net.createServer().listen(0, '127.0.0.1');
      await new Promise((resolve) => { other.once('listening', resolve); });
      await stopWebRemoteServer();
      config.webRemotePort = (other.address() as net.AddressInfo).port;

      const state = await syncWebRemoteServer();
      expect(state).toMatchObject({ running: false, error: expect.stringContaining('is used by another app') });

      await new Promise((resolve) => { other.close(resolve); });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
      try {
        await syncWebRemoteServer();
      } finally {
        vi.useRealTimers();
      }
      expect(await getWebRemoteState()).toMatchObject({ running: true, error: null });

      // Turning it off leaves no old error behind.
      config.webRemoteEnabled = false;
      expect(await syncWebRemoteServer()).toMatchObject({ running: false, error: null, urls: [] });
    });

    it('reports running only when every selection is listening', async () => {
      const state = await getWebRemoteState();
      expect(state.running).toBe(true);
      expect(state.bindings).toHaveLength(1);
      expect(state.bindings[0].state).toBe('listening');
    });

    it('reports a selection whose interface is down as pending, not running', async () => {
      await stopWebRemoteServer();
      config.webRemoteBindSelections = [
        { kind: 'address', address: '127.0.0.1' },
        { kind: 'interface', interfaceName: 'utun-does-not-exist', family: 'IPv4' } as never,
      ];
      await startWebRemoteServer();
      port = boundPort();

      const state = await getWebRemoteState();
      expect(state.running).toBe(false);
      expect(state.bindings.map((binding) => binding.state)).toEqual(['listening', 'pending']);
    });

    /**
     * The whole point of storing intent rather than addresses is that picking
     * an interface which is not up yet still binds once it appears. Binding
     * *nothing* used to throw, and `syncWebRemoteServer` answered a throw by
     * stopping the binder — which killed the reconciliation poll that would
     * have done the binding. Selecting a disconnected VPN therefore never
     * recovered when it connected, which is the exact failure the durable
     * intent model exists to prevent.
     */
    it('keeps reconciling when nothing can bind yet', async () => {
      await stopWebRemoteServer();
      config.webRemoteBindSelections = [
        { kind: 'interface', interfaceName: 'utun-does-not-exist', family: 'IPv4' } as never,
      ];

      await expect(startWebRemoteServer()).resolves.toBeUndefined();

      const state = await getWebRemoteState();
      expect(state.running).toBe(false);
      expect(state.bindings.map((binding) => binding.state)).toEqual(['pending']);
      // Still active, so the poll that binds it later is still running.
      expect(state.enabled).toBe(true);
    });
  });
  describe('audit log', () => {
    it('records the invoked channel, not the raw URL', async () => {
      await invoke('space:list');
      const latest = auditLog.recent(1)[0];
      expect(latest).toMatchObject({ channel: 'space:list', status: 200, outcome: 'ok', identity: 'token' });
    });

    it('never records a query string, which is where a token would be', async () => {
      await request(`/api/health?token=${TOKEN}`);
      expect(auditLog.recent(1)[0].path).toBe('/api/health');
    });

    it('leaves out the files the app loads, which would bury everything else', async () => {
      await request('/api/health', { headers: { Authorization: `Bearer ${TOKEN}` } });
      await request('/index.html');
      expect(auditLog.recent(1)[0].path).toBe('/api/health');
    });

    it('marks a rejected request as denied', async () => {
      await request('/api/health');
      expect(auditLog.recent(1)[0]).toMatchObject({ status: 401, outcome: 'denied' });
    });
  });

  describe('rate limiting', () => {
    it('rejects a caller that floods /api/invoke and tells it when to retry', async () => {
      const send = () => invoke('space:list');

      // Derived from the policy rather than hardcoded: the burst allowance is
      // tuned to what a real page load costs, so a literal here would have to
      // be chased every time that changes. The headroom covers tokens the
      // sustained rate hands back while the loop is running.
      const ceiling = rateLimitPolicy.burst * 3;
      let limited: Awaited<ReturnType<typeof send>> | null = null;
      let allowedBeforeLimit = 0;
      for (let i = 0; i < ceiling && !limited; i += 1) {
        const res = await send();
        if (res.status === 429) limited = res;
        else allowedBeforeLimit += 1;
      }

      expect(limited).not.toBeNull();
      expect(limited!.headers['retry-after']).toBeDefined();
      expect((limited!.json() as { error: { code: string } }).error.code).toBe('rate_limited');

      // The ceiling is there to stop a runaway client, not to interrupt a
      // normal one. A cold page load spends roughly a dozen calls before it
      // paints and a reload spends them again immediately, so anything that
      // cuts in around a few page loads is a limit the app trips over itself.
      // Asserted here rather than in its own test because the bucket is
      // process-wide and a separate test would depend on execution order.
      expect(allowedBeforeLimit).toBeGreaterThan(15 * 4);
    });
  });

  describe('cache policy', () => {
    it('caches content-hashed bundles forever', () => {
      expect(cacheControlFor('/dist/web/app.d4eb09cff260.js')).toBe('public, max-age=31536000, immutable');
    });

    it('never caches the service worker', () => {
      expect(cacheControlFor('/dist/web/sw.js')).toBe('no-cache');
    });

    it('revalidates index.html so a new bundle is picked up', () => {
      expect(cacheControlFor('/dist/web/index.html')).toBe('no-cache');
    });
  });

  describe('attachment route', () => {
    const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };

    it('requires spaceId and path', async () => {
      const res = await request('/api/attachment', auth);
      expect(res.status).toBe(400);
    });

    it('requires authentication', async () => {
      const res = await request('/api/attachment?spaceId=sp1&path=a.png');
      expect(res.status).toBe(401);
    });

    it('404s when the path escapes the space', async () => {
      const res = await request('/api/attachment?spaceId=sp1&path=../../etc/passwd', auth);
      expect(res.status).toBe(404);
    });

    it('404s for an unknown space', async () => {
      const res = await request('/api/attachment?spaceId=nope&path=a.png', auth);
      expect(res.status).toBe(404);
    });

    it('404s for a missing file', async () => {
      const res = await request('/api/attachment?spaceId=sp1&path=assets/gone.png', auth);
      expect(res.status).toBe(404);
    });

    it('404s for a directory rather than faulting', async () => {
      // Streaming a directory throws, which would take the request handler
      // down instead of answering it.
      const res = await request('/api/attachment?spaceId=sp1&path=assets', auth);
      expect(res.status).toBe(404);
    });

    it('serves an image, and notices when an agent replaces it', async () => {
      const first = await request('/api/attachment?spaceId=sp1&path=assets/a.png', auth);
      expect(first.status).toBe(200);
      expect(first.headers['content-type']).toBe('image/png');
      expect(first.headers['content-disposition']).toBeUndefined();
      expect(first.body).toBe('pixels');

      const again = () => request('/api/attachment?spaceId=sp1&path=assets/a.png', {
        headers: { ...auth.headers, 'If-None-Match': String(first.headers.etag) },
      });
      expect(first.headers['cache-control']).toBe('private, no-cache');
      expect((await again()).status).toBe(304);
      fs.writeFileSync(path.join(spaceDir(), 'assets', 'a.png'), 'other pixels');
      expect((await again()).body).toBe('other pixels');
    });

    // Agents write into this folder. Opened as a page on our address, their
    // file could use the browser's session to approve its own requests.
    it('never lets a file run as part of whim', async () => {
      fs.writeFileSync(path.join(spaceDir(), 'réport.html'), '<script>fetch("/api/invoke")</script>');
      const page = await request(`/api/attachment?spaceId=sp1&path=${encodeURIComponent('réport.html')}`, auth);
      expect(page.status).toBe(200);
      expect(page.headers['content-disposition']).toBe("attachment; filename*=UTF-8''r%C3%A9port.html");

      fs.writeFileSync(path.join(spaceDir(), 'drawing.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const drawing = await request('/api/attachment?spaceId=sp1&path=drawing.svg', auth);
      expect(drawing.headers['content-disposition']).toBeUndefined();
      for (const res of [page, drawing]) {
        expect(res.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
        expect(res.headers['x-content-type-options']).toBe('nosniff');
      }
    });

    // Safari asks for the first two bytes and gives up on a full answer.
    it('sends part of a recording when asked', async () => {
      fs.writeFileSync(path.join(spaceDir(), 'voice.webm'), '0123456789');
      const part = (range: string) => request('/api/attachment?spaceId=sp1&path=voice.webm', { headers: { ...auth.headers, Range: range } });
      expect(await part('bytes=0-1')).toMatchObject({ status: 206, body: '01', headers: { 'content-range': 'bytes 0-1/10' } });
      expect(await part('bytes=7-')).toMatchObject({ status: 206, body: '789' });
      expect(await part('bytes=-3')).toMatchObject({ status: 206, body: '789' });
      expect(await part('bytes=20-')).toMatchObject({ status: 416 });
    });

    it('closes the file when the browser stops the download', async () => {
      const file = path.join(spaceDir(), 'large.mp4');
      fs.writeFileSync(file, Buffer.alloc(8 * 1024 * 1024));
      const opened = vi.spyOn(fs.ReadStream.prototype, '_destroy');
      await new Promise<void>((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/api/attachment?spaceId=sp1&path=large.mp4', ...auth }, (res) => {
          res.once('data', () => { req.destroy(); resolve(); });
        });
        req.on('error', () => { /* expected */ });
      });
      await vi.waitFor(() => expect(opened).toHaveBeenCalled());
      opened.mockRestore();
    });

    it('serves an image referenced from a page in that space', async () => {
      // A page is a canvas with a synthetic id. Looking it up as a space
      // returns nothing, which is why images in pages used to 404.
      const id = encodeURIComponent(`__page__sp1/${encodeURIComponent('Meeting notes')}`);
      const res = await request(`/api/attachment?spaceId=${id}&path=assets/a.png`, auth);
      expect(res.status).toBe(200);
      expect(res.body).toBe('pixels');
    });

    it('serves an image referenced from a linked workspace file', async () => {
      const target = encodeURIComponent(path.join(spaceDir(), 'canvas.md'));
      const id = encodeURIComponent(`__file__${target}`);
      const res = await request(`/api/attachment?spaceId=${id}&path=assets/a.png`, auth);
      expect(res.status).toBe(200);
      expect(res.body).toBe('pixels');
    });

    it('refuses a linked-file id pointing outside the workspace', async () => {
      // Both the id and the path come from the client, so the id must not be
      // able to relocate the read to anywhere on disk.
      const target = encodeURIComponent(path.join(outsideRoot, 'secret.txt'));
      const id = encodeURIComponent(`__file__${target}`);
      const res = await request(`/api/attachment?spaceId=${id}&path=secret.txt`, auth);
      expect(res.status).toBe(404);
    });

    it('refuses a symlink pointing out of the space', async () => {
      fs.symlinkSync(path.join(outsideRoot, 'secret.txt'), path.join(spaceDir(), 'leak.txt'));
      const res = await request('/api/attachment?spaceId=sp1&path=leak.txt', auth);
      expect(res.status).toBe(404);
    });
  });
});
