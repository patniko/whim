// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertForEvent, alertState, turnOnAlerts } from './notifications';

const shown = vi.fn();
class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  onclick: (() => void) | null = null;
  constructor(title: string, options: NotificationOptions) { shown('page', title, options.body); }
}

/** Browsers don't run a service worker on a page with an untrusted certificate, whim's default. */
function withServiceWorker(active: boolean) {
  const registration = {
    active, showNotification: async (title: string, options: NotificationOptions) => { shown('worker', title, options.body); },
  };
  vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => (active ? registration : undefined) } });
}

const question = { agentId: 'a1', requestId: 'r1', question: 'Which branch?' };

describe('alerts', () => {
  beforeEach(() => {
    shown.mockClear();
    FakeNotification.permission = 'granted';
    vi.stubGlobal('Notification', FakeNotification);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it.each([[true, 'worker'], [false, 'page']])('reaches the user with an active service worker: %s', async (active, from) => {
    withServiceWorker(active);
    alertForEvent('agent:user-input-requested', question);
    await vi.waitFor(() => expect(shown).toHaveBeenCalledWith(from, 'A worker has a question', 'Which branch?'));
  });

  it('stays quiet for routine events and while whim is on screen', async () => {
    withServiceWorker(false);
    alertForEvent('agent:status-changed', { agentId: 'a1' });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    alertForEvent('agent:user-input-requested', question);
    await Promise.resolve();
    expect(shown).not.toHaveBeenCalled();
  });

  it('says why alerts cannot work', async () => {
    withServiceWorker(false);
    expect(await turnOnAlerts()).toBeNull();
    expect(shown).toHaveBeenCalledWith('page', 'Alerts are on', expect.any(String));

    // Android refuses alerts that don't come from a service worker.
    vi.stubGlobal('Notification', Object.assign(function () { throw new TypeError('Illegal constructor'); }, {
      permission: 'granted', requestPermission: async () => 'granted',
    }));
    expect(await turnOnAlerts()).toContain('trusted certificate');

    vi.stubGlobal('Notification', { permission: 'denied', requestPermission: async () => 'denied' });
    expect(await turnOnAlerts()).toContain('blocked');

    vi.stubGlobal('Notification', undefined);
    expect(alertState()).toBe('unavailable');
    expect(await turnOnAlerts()).toContain('Home Screen');
  });
});
