// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebRemoteEvent } from '../../main/web/event-hub';
import type { ConnectionHandlers } from '../lib/client';

const client = vi.hoisted(() => ({
  pair: vi.fn(), checkSession: vi.fn(), connect: vi.fn(), dispatch: vi.fn(), connection: null as unknown as ConnectionHandlers,
}));
vi.mock('../lib/client', () => ({
  WebRemoteError: class extends Error { constructor(readonly code: string, message: string) { super(message); } },
  WebRemoteClient: class {
    pair = client.pair;
    checkSession = client.checkSession;
    connect(handlers: ConnectionHandlers) { client.connection = handlers; client.connect(); }
  },
}));
vi.mock('./transport', () => ({ createWebTransport: () => ({ transport: { platform: 'web' }, dispatch: client.dispatch }) }));
vi.mock('../../shared/whim-api', () => ({ createWhimAPI: () => ({}) }));

const event = (channel: string): WebRemoteEvent => ({ channel, payload: null, timestamp: '', source: { channel, args: [] }, seq: 1 });
const text = () => document.body.textContent;
const reload = vi.fn();
let rendererScript: HTMLScriptElement | undefined;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  client.pair.mockReset().mockResolvedValue(undefined);
  client.checkSession.mockReset().mockResolvedValue(true);
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  rendererScript = undefined;
  const append = document.body.appendChild.bind(document.body);
  vi.spyOn(document.body, 'appendChild').mockImplementation((node) => {
    if (!(node instanceof HTMLScriptElement)) return append(node);
    rendererScript = node;
    return node;
  });
  vi.spyOn(window.location, 'reload').mockImplementation(reload);
  vi.stubGlobal('__WHIM_DESKTOP_ENTRY__', '/synthetic-entry.js');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

/** Start and connect, up to an interface that runs. */
async function boot() {
  await import('./boot');
  await vi.waitFor(() => expect(client.connect).toHaveBeenCalled());
  client.connection.onOnline(true);
  client.connection.onResync();
  await vi.waitFor(() => expect(rendererScript).toBeDefined());
  rendererScript!.dispatchEvent(new Event('load'));
}

function type(value: string) {
  document.body.append(document.createElement('textarea'));
  const field = document.querySelector('textarea')!;
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('signing in', () => {
  it('uses the token from the link, and takes it out of the address', async () => {
    window.history.replaceState(null, '', '/desktop/?token=secret');
    await boot();
    expect(client.pair).toHaveBeenCalledWith('secret');
    expect(window.location.href).not.toContain('secret');
  });

  it('asks for the token when there is none, and says what is wrong with it', async () => {
    client.checkSession.mockResolvedValue(false);
    client.pair.mockRejectedValueOnce(Object.assign(new Error('That token is not right.'), { code: 'auth_failed' }));
    await import('./boot');
    const submit = (token: string) => {
      document.querySelector('input')!.value = token;
      document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    };
    await vi.waitFor(() => expect(document.querySelector('form')).not.toBeNull());
    submit('wrong');
    await vi.waitFor(() => expect(text()).toContain('That token is not right.'));
    submit('right');
    await vi.waitFor(() => expect(client.connect).toHaveBeenCalled());
    expect(document.querySelector('.web-boot')).toBeNull();
  });

  it('waits for whim, and keeps the token until it was used', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/desktop/?token=secret');
    client.pair.mockRejectedValueOnce(Object.assign(new Error("whim can't be reached."), { code: 'offline' }));
    await import('./boot');
    await vi.advanceTimersByTimeAsync(0);
    expect(text()).toContain("whim can't be reached.");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.pair.mock.calls).toEqual([['secret'], ['secret']]);
    expect(client.connect).toHaveBeenCalled();
  });
});

describe('staying up to date', () => {
  it('loads the interface even when events do not arrive', async () => {
    vi.useFakeTimers();
    await import('./boot');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(rendererScript).toBeDefined();
  });

  it('reloads after missing events, but not for the first connection', async () => {
    await boot();
    client.connection.onEvent(event('space:deleted'));
    expect(client.dispatch).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    client.connection.onResync();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('leaves reloading to the user while something is typed', async () => {
    await boot();
    type('half a sentence');
    client.connection.onResync();
    client.connection.onResync();
    expect(reload).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.web-notice')).toHaveLength(1);
    document.querySelector<HTMLButtonElement>('.web-notice button')!.click();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('ignores what happens in another workspace, and offers to go there', async () => {
    await boot();
    type('half a sentence');
    client.checkSession.mockImplementation(async () => { client.connection.onWorkspaceChanged(); return true; });
    client.connection.onEvent(event('workspace:changed'));
    client.connection.onEvent(event('space:index-changed'));
    expect(client.dispatch).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(text()).toContain('whim switched to another workspace.');
  });

  it('shows that the connection is lost until it is back', async () => {
    await boot();
    client.connection.onOnline(false);
    const note = document.querySelector('.web-offline');
    expect(note).not.toBeNull();
    // Each failed try says this again. A new note would fade in from nothing every time.
    client.connection.onOnline(false);
    expect(document.querySelector('.web-offline')).toBe(note);
    client.connection.onOnline(true);
    expect(document.querySelector('.web-offline')).toBeNull();
  });
});
