import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import * as zlib from 'zlib';
import { createHash } from 'crypto';
import type { Socket } from 'net';
import { pipeline, type Duplex } from 'stream';
import { app } from 'electron';
import * as QRCode from 'qrcode';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  WebRemoteBindingStatus,
  WebRemoteBindSelection,
  WebRemoteDevice,
  WebRemoteState,
  WebRemoteTlsState,
} from '../../shared/ipc-contract';
import { MAX_UPLOAD_BYTES, UPLOAD_CHANNELS } from '../../shared/web-access';
import {
  ensureWebRemoteToken,
  getConfig,
  getConfigValue,
  normalizeWebRemotePort,
  setConfigValue,
} from '../config';
import {
  extractHttpToken,
  extractWebSocketProtocolToken,
  getRemoteAddress,
  WebRemoteAuthenticator,
} from './auth';
import { normalizeAddress, redactPath, WebRemoteAuditLog, WebRemoteRateLimiter } from './audit';
import { WebRemoteBinder, type BoundListener } from './binder';
import { createHostPolicy, parseHostHeader, type HostPolicy } from './hosts';
import {
  listWebRemoteInterfaces,
  normalizeBindSelections,
  pickPhoneAddress,
  reachableAddresses,
  resolveBindSelections,
} from './interfaces';
import { resolveTls, type TlsMaterial } from './tls';
import {
  buildClearedSessionCookie,
  buildSessionCookie,
  DeviceSessionStore,
  type WebRemoteDeviceRecord,
} from './sessions';
import { GatewayError, invokeWebRemoteCommand } from './gateway';
import { currentEventSequence, replayEventsSince, subscribeWebRemoteEvents } from './event-hub';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Slowloris / half-open socket protection. Without these a stalled client can
 * hold a connection open indefinitely. Requests get longer than headers so a
 * large picture can finish on a slow phone connection.
 */
const HEADERS_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const KEEP_ALIVE_TIMEOUT_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 30_000;

/** Open event streams, with the paired device each one belongs to. */
const clients = new Map<WebSocket, WebRemoteDevice | undefined>();
// Browsers only listen, so anything they send stays tiny.
const webSockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
let lastError: string | null = null;
let tlsMaterial: TlsMaterial | null = null;
let tlsState: WebRemoteTlsState = {
  mode: 'auto', active: false, fingerprint: null, expiresAt: null, error: null,
};
let hostPolicy: HostPolicy = createHostPolicy({ boundAddresses: [], allowedHosts: [] });

export const sessionStore = new DeviceSessionStore({
  load: () => (getConfigValue('webRemoteDevices') as WebRemoteDeviceRecord[] | undefined) ?? [],
  save: (records) => setConfigValue('webRemoteDevices', records),
  onRemoved: (deviceIds) => {
    for (const [client, device] of clients) {
      if (device && deviceIds.includes(device.id)) client.terminate();
    }
  },
});

const authenticator = new WebRemoteAuthenticator(
  () => getConfigValue('webRemoteToken'),
  sessionStore,
  (records) => setConfigValue('webRemoteLockouts', records),
);

export const auditLog = new WebRemoteAuditLog();
/**
 * Sized from what the interface actually does, not from a round number.
 *
 * A cold load spends roughly a dozen calls before it paints, a reload spends
 * them again immediately, and each open subagent view adds a timer — so the
 * burst allowance has to cover several page loads back to back or the app
 * rate-limits itself while behaving normally. The sustained ceiling is what
 * bounds a runaway loop or a hostile client, and 600/min is still an order of
 * magnitude below anything that could be used to hammer the host.
 */
const RATE_LIMIT_BURST = 240;
const RATE_LIMIT_PER_MINUTE = 600;
export const rateLimitPolicy = { burst: RATE_LIMIT_BURST, perMinute: RATE_LIMIT_PER_MINUTE };
const rateLimiter = new WebRemoteRateLimiter(RATE_LIMIT_BURST, 60_000, Date.now, RATE_LIMIT_PER_MINUTE);

const binder = new WebRemoteBinder({
  listen: (address, port) => startListener(address, port),
  onChange: () => {
    // The Host allowlist is derived from what we are actually listening on, so
    // it has to be rebuilt whenever the set of bindings changes.
    updateHostPolicy();
    lastError = describeBindingProblems();
  },
});

/**
 * Starting takes a moment, so turning remote access off meanwhile must wait for
 * it. Otherwise the server would come up after the user had switched it off.
 */
let transition: Promise<unknown> = Promise.resolve();
function afterTransition<T>(run: () => Promise<T>): Promise<T> {
  const result = transition.then(run);
  transition = result.catch(() => { /* reported to whoever asked */ });
  return result;
}

export function syncWebRemoteServer(): Promise<WebRemoteState> {
  return afterTransition(applyConfig);
}

export function restartWebRemoteServer(): Promise<WebRemoteState> {
  return afterTransition(async () => {
    await stop();
    return applyConfig();
  });
}

export function stopWebRemoteServer(): Promise<void> {
  return afterTransition(stop);
}

async function applyConfig(): Promise<WebRemoteState> {
  if (getConfigValue('webRemoteEnabled')) {
    try {
      await startWebRemoteServer();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[web-remote] Failed to start:', message);
      await stop();
      lastError = message;
    }
  } else {
    await stop();
  }
  return getWebRemoteState();
}

export async function startWebRemoteServer(): Promise<void> {
  if (!getConfigValue('workspace')) {
    throw new Error('Choose a workspace before turning on remote web access.');
  }

  authenticator.hydrate(getConfigValue('webRemoteLockouts'));
  ensureWebRemoteToken();

  const config = getConfig();
  const port = normalizeWebRemotePort(config.webRemotePort);
  const selections = normalizeBindSelections(config.webRemoteBindSelections);

  // TLS material has to exist before the first listener is created, since the
  // listener type (http vs https) depends on it.
  await applyTls(selections);

  // Refuse to listen in the clear on anything routable. `applyTls` records the
  // reason; binding anyway would put the pairing token and the session cookie
  // on the wire in plaintext.
  if (!tlsState.active && tlsState.error) {
    throw new Error(tlsState.error);
  }

  updateHostPolicy();

  if (binder.isActive()) {
    await binder.update(selections, port);
  } else {
    await binder.start(selections, port);
  }

  // A missing network or a busy port isn't final, so this doesn't fail: the
  // binder keeps trying, and Settings shows what it is waiting for.
  lastError = describeBindingProblems();
}

/** Why remote access isn't fully working, or null. A missing network only counts when nothing else works. */
function describeBindingProblems(): string | null {
  const nothingBound = binder.boundAddresses().length === 0;
  const problems = binder.status()
    .filter((entry) => entry.state === 'failed' || (nothingBound && entry.state === 'pending'));
  return problems.map((entry) => `${entry.label}: ${entry.detail}`).join('; ') || null;
}

async function stop(): Promise<void> {
  await binder.stop();
  lastError = null;
  tlsMaterial = null;
  tlsState = { mode: getConfigValue('webRemoteTlsMode') ?? 'auto', active: false, fingerprint: null, expiresAt: null, error: null };
  updateHostPolicy();
}

/** Live listeners, exposed for diagnostics and tests. */
export function listWebRemoteListeners(): BoundListener[] {
  return binder.listening();
}

/**
 * Force an immediate re-resolve of selections against the current network.
 * Called on wake from sleep, where interfaces routinely change while the
 * poll timer was suspended.
 */
export async function refreshWebRemoteBindings(): Promise<void> {
  await binder.refresh();
}

export async function getWebRemoteState(): Promise<WebRemoteState> {
  const config = getConfig();
  const token = ensureWebRemoteToken();
  const selections = normalizeBindSelections(config.webRemoteBindSelections);
  const interfaces = listWebRemoteInterfaces();

  const addresses = reachableAddresses(binder.boundAddresses(), interfaces);
  // A code for an address only this computer can open would be a dead end.
  const phoneAddress = pickPhoneAddress(addresses, interfaces);

  let qrDataUrl: string | null = null;
  if (phoneAddress) {
    try {
      qrDataUrl = await QRCode.toDataURL(remoteUrl(phoneAddress, config.webRemotePort, token), { margin: 1, width: 192 });
    } catch (err) {
      console.warn('[web-remote] Failed to render QR code:', err);
    }
  }

  return {
    enabled: config.webRemoteEnabled,
    // Honest: partially-bound is not "running".
    running: binder.isActive() && binder.isFullyBound(),
    port: config.webRemotePort,
    token,
    selections,
    bindings: binder.isActive() ? binder.status() : previewStatus(selections),
    interfaces,
    urls: addresses.map((address) => remoteUrl(address, config.webRemotePort, token)),
    qrDataUrl,
    error: lastError,
    tls: tlsState,
    tlsCertPath: config.webRemoteTlsCertPath,
    tlsKeyPath: config.webRemoteTlsKeyPath,
    allowedHosts: config.webRemoteAllowedHosts,
    devices: sessionStore.list(),
    activity: auditLog.recent(30),
  };
}

/** Status shown while the server is stopped: what *would* be bound. */
function previewStatus(selections: WebRemoteBindSelection[]): WebRemoteBindingStatus[] {
  return resolveBindSelections(selections).map((entry) => ({
    selection: entry.selection,
    label: entry.label,
    scope: entry.scope,
    state: 'pending' as const,
    addresses: entry.addresses,
    detail: entry.addresses.length > 0
      ? 'Not started.'
      : 'Not connected right now.',
  }));
}

function startListener(address: string, port: number): Promise<BoundListener> {
  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    void handleHttp(req, res).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const message = err instanceof Error ? err.message : 'Something went wrong in whim.';
      if (err instanceof GatewayError) sendError(res, err.status, err.code, message);
      else sendError(res, 500, 'request_failed', message);
      // Read what is left of a refused body, or the browser reports a broken
      // connection instead of the answer.
      req.resume();
    });
  };

  const server = tlsMaterial
    ? https.createServer({ cert: tlsMaterial.cert, key: tlsMaterial.key }, handler)
    : http.createServer(handler);

  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;

  server.on('upgrade', handleUpgrade);

  // Every connection, including event streams and unfinished TLS handshakes,
  // which the server doesn't track itself.
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      console.warn(`[web-remote] Could not listen on ${address}:${port}:`, err);
      reject(new Error(describeListenError(err, port)));
    };
    const onListening = () => {
      server.off('error', onError);
      server.on('error', (err) => console.warn('[web-remote] Server error:', err));
      resolve({
        address,
        port,
        server,
        close: () => new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
          // Quitting and saving settings wait for this, and a browser may stay
          // connected for hours.
          for (const socket of sockets) socket.destroy();
        }),
      });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, address);
  });
}

function describeListenError(err: NodeJS.ErrnoException, port: number): string {
  if (err.code === 'EADDRINUSE') return `Port ${port} is used by another app. Choose another port, or close that app.`;
  if (err.code === 'EACCES') return `whim is not allowed to use port ${port}. Choose another port.`;
  return 'whim could not listen on this address.';
}

function openEventStream(ws: WebSocket, device: WebRemoteDevice | undefined, lastSeq: number): void {
  clients.set(ws, device);

  // Replay anything the client missed while it was disconnected. Mobile
  // browsers suspend sockets aggressively, and without this the UI silently
  // shows stale state after every backgrounding.
  const replay = replayEventsSince(lastSeq);

  ws.send(JSON.stringify({
    type: 'hello',
    seq: currentEventSequence(),
    resyncRequired: replay.kind === 'resync-required',
  }));

  if (replay.kind === 'events') {
    for (const event of replay.events) {
      ws.send(toBrowserJson({ type: 'event', event }));
    }
  }

  const unsubscribe = subscribeWebRemoteEvents((event) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(toBrowserJson({ type: 'event', event }));
    }
  });

  // Liveness: a NAT or mobile radio can drop a connection without either
  // side seeing a FIN, leaving a half-open socket that looks "live" while
  // delivering nothing.
  let awaitingPong = false;
  const heartbeat = setInterval(() => {
    if (awaitingPong) {
      ws.terminate();
      return;
    }
    awaitingPong = true;
    ws.ping();
    // Browsers don't tell the page about pings, so it gets a message as well.
    ws.send(JSON.stringify({ type: 'ping' }));
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();
  ws.on('pong', () => { awaitingPong = false; });

  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
    clients.delete(ws);
  };
  ws.on('close', cleanup);
  ws.on('error', cleanup);
}

/** What a request turned out to be, for the activity list in Settings. */
interface RequestInfo {
  identity: string;
  channel: string | null;
}

function recordActivity(req: http.IncomingMessage, info: RequestInfo, status: number, startedAt: number): void {
  auditLog.record({
    at: startedAt,
    method: req.method ?? 'GET',
    path: redactPath(req.url ?? '/'),
    channel: info.channel,
    status,
    outcome: status === 429 ? 'rate-limited'
      : status === 401 || status === 403 ? 'denied'
      : status >= 400 ? 'error'
      : 'ok',
    identity: info.identity,
    remoteAddress: normalizeAddress(getRemoteAddress(req)),
    durationMs: Date.now() - startedAt,
  });
}

function describeIdentity(device: WebRemoteDevice | undefined): string {
  return device ? `${device.label} (${device.id.slice(0, 8)})` : 'token';
}

async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const startedAt = Date.now();
  const info: RequestInfo = { identity: 'anonymous', channel: null };
  const url = requestUrl(req);
  const isApi = url?.pathname.startsWith('/api/') ?? false;

  res.on('finish', () => {
    // Loading the app takes dozens of files, which would push everything worth
    // reading off the list.
    if (isApi || res.statusCode >= 400) recordActivity(req, info, res.statusCode, startedAt);
  });

  if (!url) {
    sendError(res, 400, 'invalid_request', 'That address is not valid.');
  } else if (!hostPolicy.allows(req.headers.host)) {
    sendError(res, 403, 'host_not_allowed', 'whim does not know this hostname. Add it in Settings to use it.');
  } else if (isApi) {
    await handleApi(req, res, url, info);
  } else {
    serveStatic(req, res, url);
  }
}

async function handleApi(
  req: http.IncomingMessage, res: http.ServerResponse, url: URL, info: RequestInfo,
): Promise<void> {
  const auth = authenticator.authenticateRequest({ headers: req.headers, url, remoteAddress: getRemoteAddress(req) });
  if (!auth.ok) {
    sendError(res, auth.status, 'auth_failed', auth.message);
    return;
  }
  info.identity = describeIdentity(auth.device);

  switch (`${req.method} ${url.pathname}`) {
    case 'POST /api/session':
      pairBrowser(req, res, url, auth.device);
      return;
    case 'DELETE /api/session':
      if (auth.device) sessionStore.revoke(auth.device.id);
      res.setHeader('Set-Cookie', buildClearedSessionCookie());
      sendJson(res, 200, { ok: true, result: { signedOut: true } });
      return;
    case 'GET /api/health':
      res.setHeader(WORKSPACE_HEADER, workspaceId());
      sendJson(res, 200, { ok: true, result: { running: true } });
      return;
    case 'GET /api/attachment':
      await serveAttachment(req, res, url);
      return;
    case 'POST /api/invoke':
    case 'POST /api/upload':
      await runCommand(req, res, url, info);
      return;
    default:
      sendError(res, 404, 'not_found', 'Not found.');
  }
}

/**
 * Exchange the pairing token for a session cookie, so the token stops travelling
 * in the address and each browser can be signed out on its own.
 *
 * Only the token can do this. If a session could create another one, a stolen
 * cookie could add a browser the owner never notices, and signing out the known
 * one would not help. A browser that opens the link again sends both, and its
 * cookie is what let the request in, so the token is checked here itself.
 */
function pairBrowser(
  req: http.IncomingMessage, res: http.ServerResponse, url: URL, current: WebRemoteDevice | undefined,
): void {
  const pairing = authenticator.authenticate(extractHttpToken(req.headers, url), getRemoteAddress(req));
  if (!pairing.ok) {
    sendError(res, 403, 'pairing_required', pairing.message);
    return;
  }
  const issued = sessionStore.issue(req.headers['user-agent'], getRemoteAddress(req));
  // Pairing again replaces this browser's entry. Its other tabs lose their
  // connection, so that waits until the browser has the new cookie.
  if (current) res.on('finish', () => sessionStore.revoke(current.id));
  res.setHeader(WORKSPACE_HEADER, workspaceId());
  res.setHeader('Set-Cookie', buildSessionCookie(issued.cookieValue, { secure: tlsState.active }));
  sendJson(res, 200, { ok: true, result: { device: { id: issued.record.id, label: issued.record.label } } });
}

const WORKSPACE_HEADER = 'X-Whim-Workspace';
const SEQUENCE_HEADER = 'X-Whim-Sequence';

/**
 * Tells a page which workspace it was loaded for, and stays the same when whim
 * restarts. A page that still belongs to another workspace is refused, so a
 * late save can't land in the wrong one.
 */
function workspaceId(): string {
  return createHash('sha256').update(getConfigValue('workspace') ?? '').digest('hex').slice(0, 16);
}

/** `/api/invoke` takes a JSON call. `/api/upload` has the call in its address and a file as its body. */
async function runCommand(
  req: http.IncomingMessage, res: http.ServerResponse, url: URL, info: RequestInfo,
): Promise<void> {
  // The session cookie is sent by the browser automatically, so the request
  // being authenticated says nothing about who *initiated* it. SameSite=Strict
  // stops another site, but not another port on this machine. The content type
  // matters for the same reason: a page can only send these two to us after
  // asking permission, which it never gets.
  if (!hostPolicy.allowsOrigin(req.headers.origin, req.headers.host)) {
    throw new GatewayError('origin_not_allowed', 403, 'This page is not part of whim.');
  }
  const upload = url.pathname === '/api/upload';
  const expectedType = upload ? 'application/octet-stream' : 'application/json';
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== expectedType) {
    throw new GatewayError('unsupported_media_type', 415, `Content-Type must be ${expectedType}.`);
  }

  const body = await readBody(req);
  const call = upload ? parseUpload(url, body) : parseJson(body.toString('utf-8'));
  if (!call || typeof call !== 'object' || Array.isArray(call)) {
    throw new GatewayError('invalid_body', 400, 'Request body must be an object.');
  }
  const { channel, args, workspace } = call as Record<string, unknown>;
  if (typeof channel !== 'string') {
    throw new GatewayError('invalid_body', 400, 'channel must be a string.');
  }
  info.channel = channel;

  // Failed logins are throttled by the authenticator, but every successful
  // call does real work — spawning agents, touching the filesystem — so an
  // authenticated caller needs a ceiling too. It is checked before the command
  // runs, which is what makes a browser's retry safe.
  const limit = rateLimiter.check(info.identity);
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    throw new GatewayError('rate_limited', 429, 'Too many requests. Wait a moment, then try again.');
  }

  if (workspace !== workspaceId()) {
    throw new GatewayError('workspace_changed', 409, 'whim switched to another workspace. Reload this page to continue.');
  }
  const result = await invokeWebRemoteCommand(channel, Array.isArray(args) ? args : []);
  // Answers and events travel separately. This lets the page tell which events
  // the answer already includes.
  res.setHeader(SEQUENCE_HEADER, String(currentEventSequence()));
  sendJson(res, 200, { ok: true, result: result ?? null });
}

function parseUpload(url: URL, body: Buffer): unknown {
  const channel = url.searchParams.get('channel') ?? '';
  if (!UPLOAD_CHANNELS.includes(channel)) {
    throw new GatewayError('invalid_body', 400, 'This command does not take a file.');
  }
  const args = parseJson(url.searchParams.get('args') ?? '');
  // Sound is a list of 32-bit samples, which have to start at a multiple of four bytes.
  const data = channel === 'voice:transcribe'
    ? new Float32Array(new Uint8Array(body.subarray(0, body.length - (body.length % 4))).buffer)
    : body;
  return {
    channel,
    args: [...(Array.isArray(args) ? args : []), data],
    workspace: url.searchParams.get('workspace'),
  };
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new GatewayError('invalid_json', 400, 'Request body must be valid JSON.');
  }
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total <= MAX_UPLOAD_BYTES) {
        chunks.push(chunk);
        return;
      }
      req.off('data', onData);
      reject(new GatewayError('body_too_large', 413, `Too large. The limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`));
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
  // Node hands the socket over without an error handler, and an error nobody
  // handles would end the whole app.
  socket.on('error', () => socket.destroy());

  const startedAt = Date.now();
  const refuse = (status: number) => {
    recordActivity(req, { identity: 'anonymous', channel: null }, status, startedAt);
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
  };

  const url = requestUrl(req);
  if (url?.pathname !== '/api/events') return refuse(404);
  // WebSocket upgrades are not subject to CORS, so without an explicit Origin
  // check any page the user visits could open an authenticated socket using
  // their session cookie.
  if (!hostPolicy.allows(req.headers.host) || !hostPolicy.allowsOrigin(req.headers.origin, req.headers.host)) {
    return refuse(403);
  }

  const protocolToken = extractWebSocketProtocolToken(req.headers['sec-websocket-protocol']);
  const auth = protocolToken
    ? authenticator.authenticate(protocolToken, getRemoteAddress(req))
    : authenticator.authenticateRequest({ headers: req.headers, url, remoteAddress: getRemoteAddress(req) });
  if (!auth.ok) return refuse(auth.status);

  webSockets.handleUpgrade(req, socket, head, (ws) => {
    recordActivity(req, { identity: describeIdentity(auth.device), channel: null }, 101, startedAt);
    openEventStream(ws, auth.device, Number(url.searchParams.get('lastSeq')));
  });
}

/**
 * Where the browser assets live.
 *
 * Resolved from the compiled server's own location, which lands on dist/web
 * in a real run. Under vitest the sources run in place, so `__dirname` is
 * src/main/web and this would resolve to src/web — a directory that contains
 * TypeScript rather than a built page. WHIM_WEB_ROOT lets a test point at the
 * actual build output so route wiring is verified against what ships.
 */
function webRootDirectory(): string {
  return process.env.WHIM_WEB_ROOT
    ? path.resolve(process.env.WHIM_WEB_ROOT)
    : path.resolve(__dirname, '..', '..', 'web');
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method not allowed');
    return;
  }

  const root = webRootDirectory();
  const resolved = path.resolve(root, `.${safeDecode(url.pathname)}`);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  const filePath = statFile(resolved)?.isDirectory() ? path.join(resolved, 'index.html') : resolved;
  const stats = statFile(filePath);
  if (!stats?.isFile()) {
    sendText(res, 404, 'Not found');
    return;
  }

  const type = MIME_TYPES[path.extname(filePath)] || 'application/octet-stream';
  const headers: Record<string, string> = {
    ...securityHeaders(),
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    'Content-Type': type,
    'Cache-Control': cacheControlFor(filePath),
  };

  // Text assets over a phone connection are worth compressing; images and
  // fonts are already compressed and would only burn CPU.
  const encoding = negotiateEncoding(req.headers['accept-encoding']);
  sendFile(req, res, filePath, stats, headers,
    encoding && /^(text\/|application\/(javascript|json|svg))/.test(type) ? encoding : null);
}

function safeDecode(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function statFile(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

/** Answers a conditional or partial request where possible, and streams the file otherwise. */
function sendFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  stats: fs.Stats,
  headers: Record<string, string>,
  encoding: 'br' | 'gzip' | null = null,
): void {
  headers.ETag = `W/"${stats.size.toString(16)}-${stats.mtimeMs.toString(16)}"`;
  if (req.headers['if-none-match'] === headers.ETag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  let start = 0;
  let end = stats.size - 1;
  let status = 200;
  if (encoding) {
    headers['Content-Encoding'] = encoding;
    headers.Vary = 'Accept-Encoding';
  } else {
    // Safari plays sound and video only from a server that can send parts of a file.
    headers['Accept-Ranges'] = 'bytes';
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      if (!range[1]) start = Math.max(0, stats.size - Number(range[2]));
      else {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      }
      if (start > end) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stats.size}` });
        res.end();
        return;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${stats.size}`;
    }
    headers['Content-Length'] = String(end - start + 1);
  }

  res.writeHead(status, headers);
  if (req.method === 'HEAD' || stats.size === 0) {
    res.end();
    return;
  }

  // `pipeline` also closes the file when the browser stops the download.
  const file = fs.createReadStream(filePath, { start, end });
  const done = (err: NodeJS.ErrnoException | null) => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.warn('[web-remote] File could not be sent:', err);
  };
  if (encoding) pipeline(file, encoding === 'br' ? zlib.createBrotliCompress() : zlib.createGzip(), res, done);
  else pipeline(file, res, done);
}

/** Files next to a canvas, which its Markdown refers to by relative path (`attachments/shot.png`). */
async function serveAttachment(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const spaceId = url.searchParams.get('spaceId');
  const relativePath = url.searchParams.get('path');
  if (!spaceId || !relativePath) {
    sendError(res, 400, 'invalid_request', 'spaceId and path are required.');
    return;
  }

  const workspace = getConfigValue('workspace');
  const { getSpace, isInitialized } = await import('../storage');
  if (!workspace || !isInitialized()) {
    sendError(res, 503, 'no_workspace', 'No workspace is open.');
    return;
  }

  // Resolution is shared with `canvas:read-file`, so a page or a linked
  // workspace file addresses its images here exactly as it does on the
  // desktop. It carries the traversal check: any path that escapes the
  // canvas's own directory, or a `__file__` id pointing outside the
  // workspace, resolves to nothing.
  const { resolveCanvasFile } = await import('../canvas/canvas-file-root');
  const { getMimeType } = await import('../workspace');
  const { parseSyntheticPageId } = await import('../services/comment-launch-target');
  const folder = (await getSpace(parseSyntheticPageId(spaceId)?.realSpaceId ?? spaceId))?.folder ?? null;
  const absolute = resolveCanvasFile(workspace, spaceId, relativePath, () => folder);
  const stats = absolute ? statFile(absolute) : null;
  if (!absolute || !stats?.isFile()) {
    sendError(res, 404, 'not_found', 'File not found.');
    return;
  }

  const type = getMimeType(absolute);
  const headers: Record<string, string> = {
    ...securityHeaders(),
    // Agents write these files, and some came from the internet. A page or a
    // drawing opened from here must not run as part of whim, where it could
    // use the browser's session.
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'Content-Type': type,
    // Ask again each time, so a picture an agent replaced shows up.
    'Cache-Control': 'private, no-cache',
  };
  if (!/^(image|audio|video)\//.test(type)) {
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeRfc5987(path.basename(absolute))}`;
  }
  sendFile(req, res, absolute, stats, headers);
}

function encodeRfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Content-hashed filenames (`app.<hash>.js`) can be cached indefinitely. */
const HASHED_ASSET_RE = /\.(?:[0-9a-f]{12}|[A-Z0-9]{8})\.(js|css)$/;

export function cacheControlFor(filePath: string): string {
  // A cached service worker would pin the app to an old shell indefinitely,
  // since the worker is what decides when to fetch a new one.
  if (path.basename(filePath) === 'sw.js') return 'no-cache';
  if (HASHED_ASSET_RE.test(filePath)) return 'public, max-age=31536000, immutable';
  // index.html must always be revalidated, or a client would never learn about
  // a new bundle. `no-cache` still permits a cheap 304.
  return 'no-cache';
}

function negotiateEncoding(header: string | undefined): 'br' | 'gzip' | null {
  if (!header) return null;
  const accepted = header.toLowerCase();
  if (accepted.includes('br')) return 'br';
  if (accepted.includes('gzip')) return 'gzip';
  return null;
}

/**
 * Baseline hardening headers.
 *
 * `Referrer-Policy` matters most here: canvas content routinely links out, and
 * without it the bootstrap URL (which carries the token) would leak to every
 * site the user clicks through to.
 */
function securityHeaders(): Record<string, string> {
  return {
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    // Another port on this computer counts as the same site, so its pages could
    // otherwise show our images.
    'Cross-Origin-Resource-Policy': 'same-origin',
    // Versions up to 0.0.19 made browsers insist on HTTPS for this hostname for
    // a year, on every port. This makes them forget it.
    ...(tlsState.active ? { 'Strict-Transport-Security': 'max-age=0' } : {}),
  };
}

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // The bundled app uses inline styles; scripts stay same-origin only.
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // Canvases can show pictures from the web, as they do on the desktop.
  "img-src 'self' https: data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

/** Only the desktop can turn a sandbox off, so browsers aren't offered that answer to a prompt. */
function toBrowserJson(value: unknown): string {
  const json = JSON.stringify(value);
  // Looking at every field of a large answer would hold up the whole app.
  return !json.includes('"allowedDecisions"') ? json : JSON.stringify(value, (key, field) => (
    key === 'allowedDecisions' && Array.isArray(field) ? field.filter((decision) => decision !== 'disable') : field
  ));
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, { ...securityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(toBrowserJson(body));
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { ok: false, error: { code, message } });
}

/** The path and query of a request, or null when they can't be read. The Host header is checked separately. */
function requestUrl(req: http.IncomingMessage): URL | null {
  try {
    return new URL(req.url || '/', 'http://whim.invalid');
  } catch {
    return null;
  }
}

/**
 * The path the shared URLs and QR code point at.
 *
 * `/desktop` serves whim's real interface; `/` serves the lightweight client.
 * The full interface is what people are actually asking for when they open the
 * app from another device, so it is what they get by default.
 */
const PRIMARY_PATH = '/desktop/';

function remoteUrl(address: string, port: number, token: string): string {
  const scheme = tlsState.active ? 'https' : 'http';
  const host = address.includes(':') ? `[${address}]` : address;
  return `${scheme}://${host}:${port}${PRIMARY_PATH}?token=${encodeURIComponent(token)}`;
}

function updateHostPolicy(): void {
  hostPolicy = createHostPolicy({
    boundAddresses: binder.boundAddresses(),
    allowedHosts: getConfigValue('webRemoteAllowedHosts') ?? [],
  });
}

/**
 * Resolve TLS material for the addresses these selections currently resolve
 * to. Loopback-only deployments stay on plain HTTP: `http://localhost` is
 * already a secure context, so a self-signed cert would add warnings for no
 * security gain.
 */
async function applyTls(selections: WebRemoteBindSelection[]): Promise<void> {
  const resolved = resolveBindSelections(selections);
  const config = getConfig();

  const result = await resolveTls({
    mode: config.webRemoteTlsMode,
    certPath: config.webRemoteTlsCertPath,
    keyPath: config.webRemoteTlsKeyPath,
    addresses: reachableAddresses(resolved.flatMap((entry) => entry.addresses)),
    extraHosts: config.webRemoteAllowedHosts.map(parseHostHeader),
    cachePath: path.join(app.getPath('userData'), 'web-remote-tls.json'),
    loopbackOnly: resolved.every((entry) => entry.scope === 'loopback'),
  });

  tlsMaterial = result.material;
  tlsState = result.state;
}
