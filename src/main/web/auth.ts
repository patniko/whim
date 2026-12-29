import { createHash, timingSafeEqual } from 'crypto';
import type { IncomingHttpHeaders, IncomingMessage } from 'http';
import type { WebRemoteDevice } from '../../shared/ipc-contract';
import { extractSessionCookie, type DeviceSessionStore } from './sessions';

export interface AuthResult {
  ok: boolean;
  status: number;
  message: string;
  /** Set when a paired browser's session was used, rather than the token. */
  device?: WebRemoteDevice;
}

interface FailureState {
  count: number;
  firstFailureAt: number;
  lockedUntil: number;
}

/** Saved in the config, so restarting whim doesn't hand out a fresh set of guesses. */
export interface WebRemoteLockoutRecord {
  key: string;
  lockedUntil: number;
}

const FAILURE_WINDOW_MS = 60_000;
const LOCKOUT_MS = 5 * 60_000;
const MAX_FAILURES = 5;

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function constantTimeTokenEqual(candidate: string, expected: string): boolean {
  return timingSafeEqual(digest(candidate), digest(expected));
}

export function extractHttpToken(headers: IncomingHttpHeaders, url: URL): string | null {
  const auth = headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim();

  const headerToken = headers['x-whim-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();

  const queryToken = url.searchParams.get('token');
  return queryToken?.trim() || null;
}

export function extractWebSocketProtocolToken(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header.join(',') : header;
  if (!value) return null;
  for (const part of value.split(',')) {
    const protocol = part.trim();
    if (protocol.startsWith('whim-token.')) return protocol.slice('whim-token.'.length);
  }
  return null;
}

export interface AuthenticateInput {
  headers: IncomingHttpHeaders;
  url: URL;
  remoteAddress: string | undefined;
}

export class WebRemoteAuthenticator {
  private readonly failures = new Map<string, FailureState>();

  constructor(
    private readonly getExpectedToken: () => string | null | undefined,
    private readonly sessions?: DeviceSessionStore,
    private readonly persist?: (records: WebRemoteLockoutRecord[]) => void,
  ) {}

  /**
   * Reload lockouts saved by a previous run. Called at server start rather
   * than in the constructor because the authenticator is a module-level
   * singleton and must not read config at import time.
   */
  hydrate(records: readonly WebRemoteLockoutRecord[] | undefined): void {
    const now = Date.now();
    for (const record of records ?? []) {
      // Expired entries are dropped rather than resurrected.
      if (record.lockedUntil > now) {
        this.failures.set(record.key, { count: MAX_FAILURES, firstFailureAt: 0, lockedUntil: record.lockedUntil });
      }
    }
  }

  /** Currently-active lockouts, for persistence. */
  activeLockouts(now = Date.now()): WebRemoteLockoutRecord[] {
    const records: WebRemoteLockoutRecord[] = [];
    for (const [key, state] of this.failures) {
      if (state.lockedUntil > now) records.push({ key, lockedUntil: state.lockedUntil });
    }
    return records;
  }

  /**
   * Accepts either a per-device session cookie or the pairing token.
   *
   * A valid session always gets in. Lockouts are about guessing the token, and
   * behind a reverse proxy a stranger's guesses come from the owner's address.
   */
  authenticateRequest(input: AuthenticateInput): AuthResult {
    const device = this.sessions?.verify(extractSessionCookie(input.headers), input.remoteAddress);
    if (device) return { ok: true, status: 200, message: 'ok', device };
    return this.authenticate(extractHttpToken(input.headers, input.url), input.remoteAddress);
  }

  authenticate(candidate: string | null | undefined, remoteAddress: string | undefined): AuthResult {
    const expected = this.getExpectedToken();
    if (!expected) {
      return { ok: false, status: 503, message: 'Remote web access is not set up yet.' };
    }
    // Offering no token isn't a guess. Every open tab does it when its session ends.
    if (!candidate) {
      return { ok: false, status: 401, message: 'Enter the pairing token to continue.' };
    }

    const key = remoteAddress || 'unknown';
    const now = Date.now();
    if ((this.failures.get(key)?.lockedUntil ?? 0) > now) {
      return { ok: false, status: 429, message: 'Too many wrong pairing tokens. Wait 5 minutes, then try again.' };
    }

    if (constantTimeTokenEqual(candidate, expected)) {
      this.failures.delete(key);
      return { ok: true, status: 200, message: 'ok' };
    }

    this.recordFailure(key, now);
    return { ok: false, status: 401, message: 'That pairing token is wrong. Copy it again from Settings.' };
  }

  private recordFailure(key: string, now: number): void {
    for (const [address, state] of this.failures) {
      if (state.lockedUntil <= now && now - state.firstFailureAt > FAILURE_WINDOW_MS) this.failures.delete(address);
    }
    const existing = this.failures.get(key);
    const next: FailureState = existing
      ? { ...existing, count: existing.count + 1 }
      : { count: 1, firstFailureAt: now, lockedUntil: 0 };

    if (next.count >= MAX_FAILURES) {
      next.lockedUntil = now + LOCKOUT_MS;
    }

    this.failures.set(key, next);
    if (next.lockedUntil > now) this.persist?.(this.activeLockouts(now));
  }
}

export function getRemoteAddress(req: IncomingMessage): string | undefined {
  return req.socket.remoteAddress;
}
