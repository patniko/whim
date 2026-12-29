// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionHandlers } from './lib/client';

const server = vi.hoisted(() => ({
  pair: vi.fn(), checkSession: vi.fn(), signOut: vi.fn(),
  commands: {} as Record<string, (...args: any[]) => unknown>,
  calls: [] as unknown[][],
  seq: 0,
  handlers: null as unknown as ConnectionHandlers,
}));
vi.mock('./lib/client', async (original) => {
  const { WebRemoteError } = await original<typeof import('./lib/client')>();
  return {
    WebRemoteError,
    WebRemoteClient: class {
      pair = server.pair;
      checkSession = server.checkSession;
      signOut = server.signOut;
      invoke = async (...args: unknown[]) => (await this.invokeAt(...args)).result;
      invokeAt = async (...args: unknown[]) => {
        server.calls.push(args);
        return { result: await server.commands[args[0] as string](...args.slice(1)), seq: server.seq };
      };
      connect(handlers: ConnectionHandlers) { server.handlers = handlers; return () => {}; }
    },
  };
});

import { App } from './app';
import { WebRemoteError } from './lib/client';

const offline = () => new WebRemoteError('offline', "whim can't be reached.");
const page = (items: unknown[] = []) => ({ items, total: items.length, nextCursor: null });
const space = (over: object = {}) => ({
  id: 'space-1', description: 'Groceries', status: 'captured', updated_at: '2026-01-01T00:00:00Z', ...over,
});
const worker = (over: object = {}) => ({
  agentId: 'worker-1', selectedText: 'Buy milk', summary: '', status: 'running', spaceId: 'space-1', source: 'sdk', runLocation: 'local', ...over,
});

let root: Root;
const body = () => document.body.textContent!;
const all = <T extends HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)];
/** The button with this name that a user can reach, so not one behind another screen. */
function button(name: string): HTMLButtonElement {
  const found = all<HTMLButtonElement>('button').filter((node) => !node.closest('[inert]')
    && (node.getAttribute('aria-label') ?? node.textContent!).trim().startsWith(name));
  if (found.length === 0) throw new Error(`No button "${name}" in: ${body()}`);
  return found.at(-1)!;
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const click = (name: string) => act(async () => { button(name).click(); });
const calls = (channel: string) => server.calls.filter(([name]) => name === channel).map((call) => call.slice(1));
const announce = (channel: string, payload: unknown) => act(async () => {
  server.handlers.onEvent({ channel, payload, seq: ++server.seq, timestamp: '', source: { channel, args: [payload] } });
});
/** What the browser reports when the user goes back. */
const pressBack = () => act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
async function type(selector: string, text: string) {
  const field = all<HTMLTextAreaElement>(selector).at(-1)!;
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('confirm', () => true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // Real browsers report every step through the history like this.
  vi.spyOn(window.history, 'go').mockImplementation(() => { setTimeout(() => window.dispatchEvent(new PopStateEvent('popstate')), 0); });
  sessionStorage.clear();
  server.calls = [];
  server.seq = 1;
  server.pair.mockReset().mockResolvedValue(undefined);
  server.checkSession.mockReset().mockResolvedValue(true);
  server.commands = {
    'space:list-page': () => page([space()]),
    'agent:list-page': () => page([worker()]),
    'activity:list-page': () => page(),
    'agent:pending-interactions': () => ({ approvals: [], userInputs: [], elicitations: [], sandboxBlocks: [] }),
    'personas:list': () => [{ id: 'a', handle: 'agent', runLocation: 'local' }],
    'workspace:git-status': () => ({ available: false }),
    'space:get': () => space(),
    'agent:get': () => worker(),
    'canvas:read': () => ({ content: '# Milk' }),
    'canvas:write': () => ({ success: true }),
    'canvas:close': () => ({ success: true }),
    'agent:history-page': () => ({ ...page(), watermark: 0 }),
  };
  document.body.innerHTML = '<div id="root"></div>';
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  await settle();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open() {
  root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<App />));
  await act(async () => { server.handlers?.onOnline(true); server.handlers?.onResync(); });
  await settle();
}

describe('starting', () => {
  it('waits for whim, and uses the token from the link once it answers', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/?token=secret');
    server.pair.mockRejectedValueOnce(offline());
    root = createRoot(document.getElementById('root')!);
    await act(async () => root.render(<App />));
    expect(body()).toContain("whim can't be reached.");
    expect(window.location.search).toBe('');
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(server.pair.mock.calls).toEqual([['secret'], ['secret']]);
    expect(body()).toContain('Spaces');
  });
});

describe('lists', () => {
  it('say what went wrong, and keep the text that could not be saved', async () => {
    await open();
    server.commands['space:create'] = () => { throw offline(); };
    await type('textarea', 'Call the bank');
    await click('Capture');
    expect(body()).toContain("Could not save this space. whim can't be reached.");
    expect(document.querySelector('textarea')!.value).toBe('Call the bank');
  });

  it('show search results as they are after changing one', async () => {
    await open();
    let status = 'captured';
    server.commands['space:list-page'] = ({ query }) => page(query ? [space({ description: 'Found it', status })] : []);
    server.commands['space:update'] = (_id, updates) => { status = updates.status; };
    await type('input', 'found');
    await settle();
    await click('Done: Found it');
    await settle();
    expect(button('Done: Found it').getAttribute('aria-checked')).toBe('true');
  });

  it('get longer on request, and stay that long when something changes', async () => {
    server.commands['space:list-page'] = ({ cursor }) => (cursor
      ? page([space({ id: 'space-2', description: 'On page two' })])
      : { ...page([space()]), nextCursor: 'two' });
    await open();
    await click('Show more');
    expect(body()).toContain('On page two');
    await announce('space:title-updated', { spaceId: 'space-1', title: 'New' });
    await settle();
    expect(body()).toContain('Groceries');
    expect(body()).toContain('On page two');
  });

  it('offer another try when they do not load', async () => {
    server.commands['space:list-page'] = () => { throw new Error('boom'); };
    await open();
    expect(body()).toContain('Could not load spaces.');
    server.commands['space:list-page'] = () => page([space()]);
    await click('Try again');
    expect(body()).toContain('Groceries');
  });
});

describe('prompts', () => {
  const approval = { agentId: 'worker-1', requestId: 'r1', permissionKind: 'shell', detail: 'rm -rf build && npm run build' };

  it('are loaded, updated by events and replaced after missing some', async () => {
    server.commands['agent:pending-interactions'] = () => ({ approvals: [approval], userInputs: [], elicitations: [], sandboxBlocks: [] });
    await open();
    await click('Workers');
    expect(body()).toContain('rm -rf build && npm run build');
    await announce('agent:user-input-requested', { agentId: 'worker-1', requestId: 'r2', question: 'Which branch?', choices: ['main'] });
    expect(body()).toContain('Which branch?');

    server.commands['agent:pending-interactions'] = () => ({ approvals: [], userInputs: [], elicitations: [], sandboxBlocks: [] });
    await act(async () => server.handlers.onResync());
    await settle();
    expect(document.querySelector('.prompt')).toBeNull();
  });

  it('stay until the answer arrived', async () => {
    await open();
    await click('Workers');
    await announce('agent:approval-needed', approval);
    server.commands['agent:approve'] = () => { throw offline(); };
    await click('Approve');
    expect(body()).toContain("Your answer was not sent. whim can't be reached.");
    server.commands['agent:approve'] = () => undefined;
    await click('Approve');
    expect(calls('agent:approve').at(-1)).toEqual(['worker-1', 'r1', true]);
    expect(document.querySelector('.prompt')).toBeNull();
  });

  it('offer only what a browser may decide about a sandbox', async () => {
    await open();
    await click('Workers');
    server.commands['agent:resolve-sandbox'] = () => ({ ok: true });
    const block = { agentId: 'worker-1', kind: 'shell', target: 'curl example.com' };
    await announce('agent:sandbox-blocked', { ...block, requestId: 'r1', source: 'permission', allowedDecisions: ['allow-once', 'disable'] });
    expect(all('.prompt button').map((node) => node.textContent)).toEqual(['Buy milk ›', 'Allow once']);
    await announce('agent:sandbox-resolved', { requestId: 'r1' });
    await announce('agent:sandbox-blocked', { ...block, requestId: 'r2', source: 'post-tool-shell', allowedDecisions: [] });
    await click('Ignore');
    expect(calls('agent:resolve-sandbox')).toEqual([['worker-1', 'r2', 'allow-once']]);
  });

  it('take a filled-in form, without what was left empty', async () => {
    await open();
    await click('Workers');
    server.commands['agent:respond-elicitation'] = () => undefined;
    await announce('agent:elicitation-requested', {
      agentId: 'worker-1', requestId: 'r1', message: 'Where to?', requestedSchema: {
        type: 'object', required: ['city', 'extras'], properties: {
          city: { type: 'string', oneOf: [{ const: 'ams', title: 'Amsterdam' }, { const: 'sea', title: 'Seattle' }] },
          nights: { type: 'integer' },
          note: { type: 'string' },
          insured: { type: 'boolean' },
          extras: { type: 'array', title: 'Extras', items: { type: 'string', enum: ['breakfast', 'parking'] } },
        },
      },
    });
    await act(async () => {
      document.querySelector('select')!.value = 'sea';
      document.querySelector<HTMLInputElement>('input[name=nights]')!.value = '3';
    });
    await click('Send');
    expect(body()).toContain('Choose at least one option for “Extras”.');
    await act(async () => { document.querySelector<HTMLInputElement>('input[value=parking]')!.click(); });
    await click('Send');
    expect(calls('agent:respond-elicitation')).toEqual([
      ['worker-1', 'r1', 'accept', { city: 'sea', nights: 3, insured: false, extras: ['parking'] }],
    ]);
  });

  it('show the link of a request that is answered somewhere else', async () => {
    await open();
    await click('Workers');
    await announce('agent:elicitation-requested', { agentId: 'worker-1', requestId: 'r1', message: 'Sign in', mode: 'url', url: 'https://example.com/login' });
    expect(document.querySelector<HTMLAnchorElement>('.prompt a')!.href).toBe('https://example.com/login');
  });
});

describe('canvas', () => {
  async function openCanvas() {
    await open();
    await click('Groceries');
    await settle();
  }
  const text = () => document.querySelector<HTMLTextAreaElement>('.canvas textarea')!;

  it('closes without writing when nothing changed, also with the Back button', async () => {
    await openCanvas();
    await pressBack();
    await settle();
    expect(document.querySelector('.screen')).toBeNull();
    expect(calls('canvas:close')).toEqual([['space-1', null]]);
    expect(calls('canvas:write')).toEqual([]);
  });

  it('can always be left, and never drops text without asking', async () => {
    await openCanvas();
    await click('Edit');
    await type('.canvas textarea', '# Milk and eggs');
    server.commands['canvas:write'] = () => { throw offline(); };
    await pressBack();
    expect(document.querySelector('dialog')!.textContent).toContain('Your changes are not saved yet.');

    await click('Keep editing');
    expect(document.querySelector('dialog')).toBeNull();
    expect(text().value).toBe('# Milk and eggs');

    await click('Back');
    await click('Discard and leave');
    await settle();
    expect(document.querySelector('.screen')).toBeNull();
  });

  it('saves what was typed while offline once whim is back', async () => {
    await openCanvas();
    await click('Edit');
    server.commands['canvas:write'] = () => { throw offline(); };
    await type('.canvas textarea', '# Eggs');
    await act(async () => server.handlers.onOnline(false));
    expect(body()).toContain('Not connected to whim.');
    // Leaving the page now would lose it.
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);

    server.commands['canvas:write'] = () => ({ success: true });
    await act(async () => server.handlers.onOnline(true));
    await settle();
    expect(calls('canvas:write').at(-1)).toEqual(['space-1', '# Eggs', '# Milk']);
  });

  it('follows changes made elsewhere, and catches up after missing some', async () => {
    await openCanvas();
    await announce('canvas:content-updated', { spaceId: 'space-1', content: 'From the desktop' });
    await settle();
    expect(document.querySelector('.canvas')!.textContent).toContain('From the desktop');
    server.commands['canvas:read'] = () => ({ content: 'Written meanwhile' });
    await act(async () => server.handlers.onResync());
    await settle();
    expect(document.querySelector('.canvas')!.textContent).toContain('Written meanwhile');
  });

  it('stores the current text before restoring a version, and shows the restored one', async () => {
    let stored = '# Milk';
    server.commands['canvas:read'] = () => ({ content: stored });
    server.commands['canvas:write'] = (_id, content) => { stored = content; return { success: true }; };
    server.commands['canvas:history'] = () => ({ commits: [{ sha: 'abc', message: 'First draft', date: '2026-01-01T12:00:00Z' }] });
    server.commands['canvas:preview-version'] = () => ({ content: 'The first draft' });
    server.commands['canvas:restore'] = () => { stored = 'The first draft'; return { success: true }; };
    await openCanvas();
    await click('Edit');
    await type('.canvas textarea', '# Milk, latest');
    await click('Version history');
    await click('Jan 1');
    await settle();
    await click('Restore');
    await settle();
    const order = server.calls.map(([channel]) => channel).filter((channel) => ['canvas:write', 'canvas:restore'].includes(channel as string));
    expect(order).toEqual(['canvas:write', 'canvas:restore']);
    expect(text().value).toBe('The first draft');
    await click('Done');
    expect(stored).toBe('The first draft');
  });

  it('leaves the caret where someone is typing while others edit around it', async () => {
    server.commands['canvas:read'] = () => ({ content: 'Eggs\n\nMilk\n\nBread' });
    await openCanvas();
    await click('Edit');
    text().focus();
    text().setSelectionRange(8, 8);
    await announce('canvas:content-updated', { spaceId: 'space-1', content: 'Eggs, six\n\nMilk\n\nBread, rye' });
    await settle();
    expect(text().value.slice(0, text().selectionStart)).toBe('Eggs, six\n\nMi');
  });

  it('starts a worker on the selected text, after saving', async () => {
    await openCanvas();
    server.commands['agent:launch-from-comment'] = () => ({ agentId: 'worker-2' });
    await click('Edit');
    await type('.canvas textarea', '# Milk and eggs');
    text().setSelectionRange(2, 6);
    await click('Workers');
    await type('.dock textarea', 'Find the cheapest');
    await click('Start');
    expect(server.calls.map(([channel]) => channel).lastIndexOf('canvas:write'))
      .toBeLessThan(server.calls.map(([channel]) => channel).indexOf('agent:launch-from-comment'));
    expect(calls('agent:launch-from-comment')).toEqual([
      ['space-1', 'Find the cheapest', 'Milk', { quote: 'Milk', prefix: '', suffix: '' }, 'agent', null],
    ]);
  });

  it('opens links where they lead', async () => {
    server.commands['canvas:read'] = () => ({
      content: '[a](whim://space/space-2) [b](notes/plan.md) [c](https://example.com) [d](attachments/a%20b.pdf) ![e](attachments/shot.png)',
    });
    server.commands['canvas:resolve-link'] = () => ({ kind: 'canvas', filePath: 'C:\\ws\\space\\notes\\plan.md' });
    await openCanvas();
    await vi.waitFor(async () => { await settle(); expect(document.querySelector('.canvas a')).not.toBeNull(); });
    const link = (name: string) => all<HTMLAnchorElement>('a').find((node) => node.textContent === name)!;
    const picture = document.querySelector('.canvas img');
    await announce('agent:approval-needed', { agentId: 'worker-1', requestId: 'r1', permissionKind: 'shell', detail: 'ls' });
    expect(document.querySelector('.canvas img')).toBe(picture);
    expect([link('c').href, link('c').target]).toEqual(['https://example.com/', '_blank']);
    expect(link('d').getAttribute('href')).toBe('/api/attachment?spaceId=space-1&path=attachments%2Fa+b.pdf');
    expect(document.querySelector('.canvas img')!.getAttribute('src')).toBe('/api/attachment?spaceId=space-1&path=attachments%2Fshot.png');

    await act(async () => link('b').click());
    await settle();
    expect(calls('canvas:read').at(-1)).toEqual([`__file__${encodeURIComponent('C:\\ws\\space\\notes\\plan.md')}`]);
    await click('Back');
    await settle();
    await act(async () => link('a').click());
    await settle();
    expect(calls('canvas:read').at(-1)).toEqual(['space-2']);
  });
});

describe('conversation', () => {
  async function openWorker() {
    await open();
    await click('Workers');
    await click('Buy milk');
    await settle();
  }

  it('gives a message back when it could not be sent, and keeps it when the screen closes', async () => {
    await openWorker();
    server.commands['chat:send-message'] = () => { throw offline(); };
    await type('.screen-bottom textarea', 'And bread');
    await click('Send');
    expect(document.querySelector('.bubble')).toBeNull();
    expect(body()).toContain("Could not send your message. whim can't be reached.");

    await click('Back');
    await settle();
    await click('Buy milk');
    await settle();
    expect(all<HTMLTextAreaElement>('.screen-bottom textarea')[0].value).toBe('And bread');
  });

  it('catches up after missing events', async () => {
    await openWorker();
    server.commands['agent:history-page'] = () => ({
      ...page([{ id: 'assistant:1', type: 'assistant', content: 'Milk is in the cart.', isStreaming: false, sequence: 1 }]), watermark: 1,
    });
    await act(async () => server.handlers.onResync());
    await settle();
    expect(document.querySelector('.bubble')!.textContent).toContain('Milk is in the cart.');
  });

  it('keeps the end in view until the user scrolls up, and loads older messages on the way', async () => {
    const messages = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => ({
      id: `assistant:${from + index}`, type: 'assistant', content: `Message ${from + index}`, isStreaming: false, sequence: from + index,
    }));
    server.commands['agent:history-page'] = (_id, request) => (request?.cursor
      ? { ...page(messages(1, 40)), watermark: 80 }
      : { items: messages(41, 80), total: 80, nextCursor: 'older', watermark: 80 });
    // happy-dom has no layout, so say how big things are.
    let height = 10_000;
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
    await openWorker();
    const scroller = document.querySelector<HTMLElement>('.chat')!;
    const scrollTo = (top: number) => act(async () => { scroller.scrollTop = top; scroller.dispatchEvent(new Event('scroll')); });
    const say = (sequence: number) => announce('chat:event', {
      agentId: 'worker-1', type: 'assistant.message', messageId: String(sequence), content: 'More', sequence,
    });
    expect(scroller.scrollTop).toBe(10_000);
    expect(calls('agent:history-page')).toHaveLength(1);

    height = 10_300;
    await say(81);
    expect(scroller.scrollTop).toBe(10_300);

    await scrollTo(9_000);
    height = 10_600;
    await say(82);
    expect(scroller.scrollTop).toBe(9_000);

    await scrollTo(10_090);
    height = 10_900;
    await say(83);
    expect(scroller.scrollTop).toBe(10_900);

    await scrollTo(400);
    await settle();
    expect(calls('agent:history-page').at(-1)).toEqual(['worker-1', { cursor: 'older' }]);
  });
});
