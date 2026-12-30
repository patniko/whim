import { describe, expect, it } from 'vitest';
import {
  buildClearedSessionCookie,
  buildSessionCookie,
  describeUserAgent,
  DeviceSessionStore,
  extractSessionCookie,
  SESSION_COOKIE_NAME,
  type WebRemoteDeviceRecord,
} from './sessions';

function makeStore(now?: () => number) {
  let records: WebRemoteDeviceRecord[] = [];
  let saves = 0;
  const removed: string[] = [];
  const store = new DeviceSessionStore({
    load: () => records,
    save: (next) => { records = next; saves += 1; },
    onRemoved: (ids) => removed.push(...ids),
    now,
  });
  return { store, removed, all: () => records, saves: () => saves };
}

describe('extractSessionCookie', () => {
  it('finds the session among other cookies', () => {
    expect(extractSessionCookie({ cookie: `x=1; ${SESSION_COOKIE_NAME}=abc.def` })).toBe('abc.def');
    expect(extractSessionCookie({})).toBeNull();
  });

  // Browsers send cookies set by any port on the same hostname.
  it('is not broken by the cookies of another app', () => {
    expect(extractSessionCookie({ cookie: `other=100%; flag; ${SESSION_COOKIE_NAME}=abc.def` })).toBe('abc.def');
    expect(extractSessionCookie({ cookie: `${SESSION_COOKIE_NAME}=100%` })).toBeNull();
  });
});

describe('buildSessionCookie', () => {
  it('is HttpOnly and SameSite=Strict', () => {
    const cookie = buildSessionCookie('abc.def', { secure: false });
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
  });

  it('only sets Secure over HTTPS, since a browser drops a Secure cookie on http://', () => {
    expect(buildSessionCookie('a.b', { secure: false })).not.toContain('Secure');
    expect(buildSessionCookie('a.b', { secure: true })).toContain('Secure');
  });

  it('expires the cookie when cleared', () => {
    expect(buildClearedSessionCookie()).toContain('Max-Age=0');
  });
});

describe('describeUserAgent', () => {
  it('produces a recognizable device name', () => {
    expect(describeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Version/17.0 Safari/605.1'))
      .toBe('iPhone · Safari');
    expect(describeUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0 Safari/537.36'))
      .toBe('Mac · Chrome');
  });

  it('degrades gracefully', () => {
    expect(describeUserAgent(undefined)).toBe('Unknown device');
  });
});

describe('DeviceSessionStore', () => {
  it('issues a session that verifies', () => {
    const { store } = makeStore();
    const issued = store.issue('Mozilla/5.0 (iPhone)', '192.168.1.9');
    expect(store.verify(issued.cookieValue, '192.168.1.9')?.id).toBe(issued.record.id);
  });

  it('never persists the raw secret', () => {
    const { store, all } = makeStore();
    const issued = store.issue(undefined, undefined);
    const secret = issued.cookieValue.split('.')[1];
    expect(JSON.stringify(all())).not.toContain(secret);
  });

  it('rejects a tampered secret', () => {
    const { store } = makeStore();
    const issued = store.issue(undefined, undefined);
    const [id] = issued.cookieValue.split('.');
    expect(store.verify(`${id}.wrong-secret`, undefined)).toBeNull();
  });

  it('rejects an unknown device id', () => {
    const { store } = makeStore();
    store.issue(undefined, undefined);
    expect(store.verify('nope.secret', undefined)).toBeNull();
  });

  it('rejects malformed cookie values', () => {
    const { store } = makeStore();
    expect(store.verify(null, undefined)).toBeNull();
    expect(store.verify('nodot', undefined)).toBeNull();
    expect(store.verify('.leading', undefined)).toBeNull();
  });

  it('revokes one device without affecting the others', () => {
    const { store } = makeStore();
    const a = store.issue('Mozilla/5.0 (iPhone)', '10.0.0.1');
    const b = store.issue('Mozilla/5.0 (Macintosh)', '10.0.0.2');

    expect(store.revoke(a.record.id)).toBe(true);
    expect(store.verify(a.cookieValue, undefined)).toBeNull();
    expect(store.verify(b.cookieValue, undefined)?.id).toBe(b.record.id);
  });

  it('revokes everything at once', () => {
    const { store } = makeStore();
    const a = store.issue(undefined, undefined);
    store.revokeAll();
    expect(store.verify(a.cookieValue, undefined)).toBeNull();
    expect(store.list()).toEqual([]);
  });

  it('does not leak the secret hash to the UI listing', () => {
    const { store } = makeStore();
    store.issue('Mozilla/5.0 (iPhone)', '10.0.0.1');
    expect(store.list()[0]).not.toHaveProperty('secretHash');
  });

  // Each save rewrites the config file, and every request verifies its session.
  it('notes when a device was last used, at most once a minute', () => {
    let clock = 0;
    const { store, all, saves } = makeStore(() => clock);
    const issued = store.issue(undefined, '10.0.0.1');

    for (clock = 1_000; clock < 60_000; clock += 1_000) store.verify(issued.cookieValue, '10.0.0.2');
    expect(saves()).toBe(1);

    clock = 60_000;
    store.verify(issued.cookieValue, '10.0.0.2');
    expect(saves()).toBe(2);
    expect(all()[0]).toMatchObject({ lastSeenAt: new Date(60_000).toISOString(), lastAddress: '10.0.0.2' });
  });

  it('reports every device that loses access', () => {
    let clock = 0;
    const { store, removed } = makeStore(() => clock++);
    const first = store.issue(undefined, undefined).record.id;
    const second = store.issue(undefined, undefined).record.id;
    store.revoke(second);
    expect(removed).toEqual([second]);

    // The list holds 32, so this pushes out the one unused for longest.
    for (let i = 0; i < 32; i += 1) store.issue(undefined, undefined);
    expect(removed).toEqual([second, first]);

    store.revokeAll();
    expect(removed).toHaveLength(34);
  });
});
