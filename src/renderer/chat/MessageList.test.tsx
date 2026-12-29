// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../shared/chat-types';
import { MessageList } from './MessageList';
import type { ChatHistoryPaging } from './transcript-layout';

const renderCounts = vi.hoisted(() => new Map<string, number>());
vi.mock('./tiles/AssistantMessage', () => ({
  AssistantMessage: ({ content }: { content: string }) => {
    renderCounts.set(content, (renderCounts.get(content) || 0) + 1);
    return <div>{content}</div>;
  },
}));

let root: Root;
let host: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let observers: Map<Element, () => void>;
let heights: Map<string, number>;
const handlers = {
  emptyText: 'Nothing yet',
  onApprovalRespond: vi.fn(), onUserInputRespond: vi.fn(),
  onElicitationRespond: vi.fn(), onSandboxResolve: vi.fn(),
  onOpenSubagentDetail: vi.fn(),
};

beforeEach(() => {
  renderCounts.clear();
  frames = new Map();
  observers = new Map();
  heights = new Map();
  let next = 0;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: (entries: Array<{ target: Element }>) => void) {}
    observe(node: Element) { observers.set(node, () => this.callback([{ target: node }])); }
    unobserve(node: Element) { observers.delete(node); }
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, 800, heights.get(this.dataset.messageId || '') ?? 96);
  });
  // Like a browser, never let the position go past the height the list has right now.
  const tops = new WeakMap<Element, number>();
  const clamp = (node: Element, top: number) => {
    const height = parseFloat(node.querySelector<HTMLElement>('[role="list"]')?.style.height || '0');
    const clamped = Math.max(0, Math.min(top, height - 600));
    tops.set(node, clamped);
    return clamped;
  };
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) { return clamp(this, tops.get(this) ?? 0); });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, top: number) { clamp(this, top); });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const messages = (count: number): ChatMessage[] => Array.from({ length: count }, (_, i) => ({
  id: String(i), type: 'assistant', content: `synthetic ${i}`, isStreaming: false, timestamp: '',
}));
const render = (items: ChatMessage[], paging?: Partial<ChatHistoryPaging>) => act(() => root.render(
  <MessageList messages={items} {...handlers}
    historyPaging={paging && { hasOlder: true, loading: false, failed: false, loadOlder: () => {}, ...paging }} />));
const view = () => host.querySelector<HTMLElement>('.chat-messages')!;
const row = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
const button = (text: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.includes(text));
function scroll(top: number) {
  act(() => {
    view().scrollTop = top;
    view().dispatchEvent(new Event('scroll'));
    for (const [id, callback] of frames) { frames.delete(id); callback(16); }
  });
}
const wheel = (delta: number) => scroll(view().scrollTop + delta);
/** How far below the top of the visible area a row is drawn. */
const screenTop = (id: string) => parseFloat(row(id).style.top) - view().scrollTop;
function resize(id: string, height: number) {
  heights.set(id, height);
  act(() => observers.get(row(id))!());
}

describe('windowed chat components', () => {
  it('bounds DOM rows, memoizes stable rows, and follows streaming without smooth scrolling', () => {
    const items = messages(1000);
    render(items);
    expect(host.querySelectorAll('[data-message-id]').length).toBeLessThanOrEqual(80);
    expect(host.textContent).toContain('synthetic 999');
    const count = renderCounts.get('synthetic 998');
    heights.set('999', 196);
    render([...items.slice(0, -1), { ...items[999], content: 'changed', type: 'assistant', isStreaming: true }]);
    expect(renderCounts.get('synthetic 998')).toBe(count);
    expect(host.textContent).toContain('changed');
    expect(view().scrollTop).toBe(99_500);
  });

  it('preserves the visible anchor on prepend and on measured height changes above it', () => {
    const all = messages(1000);
    render(all.slice(100));
    scroll(10_017);
    render(all);
    expect(view().scrollTop).toBe(20_017);
    resize('199', 196);
    expect(view().scrollTop).toBe(20_117);
    render([...all, { id: 'new', type: 'assistant', content: 'tail', isStreaming: true, timestamp: '' }]);
    expect(view().scrollTop).toBe(20_117);
  });

  it('makes room for a tile that grew before the browser draws it, not a frame later', () => {
    render(messages(20));
    scroll(400);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    heights.set('5', 296);
    observers.get(row('5'))!();
    expect(row('6').style.top).toBe('800px');
  });

  it('keeps pending approval/input/elicitation/sandbox controls mounted and preserves form drafts', () => {
    const items = messages(1000);
    items[2] = { id: '2', type: 'user_input', requestId: 'input', agentId: 'a',
      question: 'Synthetic question?', responded: false, allowFreeform: true, timestamp: '' };
    items[3] = { id: '3', type: 'elicitation', requestId: 'elicit', agentId: 'a',
      message: 'Synthetic form', responded: false,
      requestedSchema: { type: 'object', properties: { title: { type: 'string' } } }, timestamp: '' };
    items[4] = { id: '4', type: 'approval', requestId: 'approve', agentId: 'a',
      permissionKind: 'read', responded: false, timestamp: '' };
    items[5] = { id: '5', type: 'sandbox_block', requestId: 'sandbox', agentId: 'a',
      source: 'permission', kind: 'read', target: '/synthetic', responded: false, timestamp: '' };
    render(items);
    const input = row('3').querySelector('input')!;
    act(() => {
      input.value = 'draft';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    scroll(20_000);
    render([...items]);
    expect(row('3').querySelector('input')).toBe(input);
    expect(input.value).toBe('draft');
    for (const id of ['2', '3', '4', '5']) expect(row(id)).not.toBeNull();
  });

  it('keeps a focused sub-agent control mounted while it is scrolled away', () => {
    const items = messages(1000);
    items[998] = { id: '998', type: 'tool_call', toolCallId: 'sub', toolName: '__subagent__',
      args: { name: 'task', displayName: 'Synthetic task', agentId: 'child', durationMs: 10 },
      completed: true, success: true, timestamp: '' };
    render(items);
    const before = row('998');
    const control = before.querySelector('button')!;
    act(() => control.focus());
    scroll(10_000);
    expect(row('998')).toBe(before);
    expect(document.activeElement).toBe(control);
  });
});

describe('where the reader is', () => {
  it('lets them leave the end in small steps while nothing is happening', () => {
    const items = messages(200);
    render(items);
    const end = view().scrollTop;
    for (let step = 1; step <= 20; step++) {
      wheel(-20);
      expect(view().scrollTop).toBe(end - 20 * step);
    }
    render([...items]);
    expect(view().scrollTop).toBe(end - 400);
  });

  it('stays put while output streams in, and follows again once they are back at the end', () => {
    const items = messages(200);
    const stream = (content: string, height: number) => {
      render([...items, { id: 'live', type: 'assistant', content, isStreaming: true, timestamp: '' }]);
      resize('live', height);
    };
    const end = () => parseFloat(host.querySelector<HTMLElement>('[role="list"]')!.style.height) - 600;
    stream('a', 200);
    stream('ab', 400);
    expect(view().scrollTop).toBe(end());

    wheel(-20);
    const position = screenTop('199');
    for (let height = 420; height <= 1200; height += 60) stream('ab'.repeat(height), height);
    expect(screenTop('199')).toBe(position);

    scroll(end());
    stream('done', 1500);
    expect(view().scrollTop).toBe(end());
  });

  it('counts the end they saw as the end, even if more arrived in that moment', () => {
    render(messages(50));
    wheel(-1000);
    render(messages(55));
    scroll(4400);
    expect(view().scrollTop).toBe(4900);

    wheel(-1000);
    render(messages(60));
    wheel(-20);
    scroll(4900);
    expect(view().scrollTop).toBe(4900);
  });

  it('never moves what they are reading when rows above turn out taller or shorter than expected', () => {
    const items = messages(300);
    // Long answers above a few short rows: they outgrow the estimate by more than the room left below the reader.
    items.forEach((item, index) => heights.set(item.id, index < 270 ? 40 + (index * 137) % 900 : 44));
    render(items);
    let largestJump = 0;
    while (view().scrollTop > 400) {
      const reading = [...host.querySelectorAll<HTMLElement>('[data-message-id]')]
        .map(item => item.dataset.messageId!).find(id => screenTop(id) >= 0)!;
      const before = screenTop(reading);
      wheel(-130);
      largestJump = Math.max(largestJump, Math.abs(screenTop(reading) - before - 130));
    }
    expect(largestJump).toBeLessThan(1);
    expect(row('0')).not.toBeNull();
  });

  it('loads older messages near the top without moving the page, and waits for Retry after a failure', () => {
    const all = messages(200);
    const loadOlder = vi.fn();
    render(all.slice(100), { loadOlder });
    expect(loadOlder).not.toHaveBeenCalled();
    scroll(700);
    expect(loadOlder).toHaveBeenCalledOnce();
    const position = screenTop('110');
    render(all.slice(100), { loadOlder, loading: true });
    render(all, { loadOlder, hasOlder: false });
    expect(screenTop('110')).toBe(position);

    scroll(0);
    render(all, { loadOlder, failed: true });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn't load earlier messages.");
    expect(loadOlder).toHaveBeenCalledOnce();
    act(() => button('Retry')!.click());
    expect(loadOlder).toHaveBeenCalledTimes(2);
  });

  it('offers the way to an unanswered prompt only while it is off screen', () => {
    const items = messages(200);
    items[20] = { id: '20', type: 'approval', requestId: 'r', agentId: 'a', permissionKind: 'shell',
      detail: 'npm test', responded: false, timestamp: '' };
    render(items);
    act(() => button('Answer needed')!.click());
    expect(screenTop('20')).toBeGreaterThanOrEqual(0);
    expect(screenTop('20')).toBeLessThan(500);
    expect(row('20').contains(document.activeElement)).toBe(true);
    expect(button('Answer needed')).toBeUndefined();
  });
});

describe('questions in saved history', () => {
  it('shows what was asked and answered, once', () => {
    const asked = (id: string, question: string, result: string): ChatMessage => ({
      id, type: 'tool_call', toolCallId: id, toolName: 'ask_user', args: { question }, result,
      completed: true, success: true, timestamp: '' });
    render([asked('1', 'Which colour?', 'User responded: Teal'), asked('2', 'Which size?', 'User selected: Large'),
      { id: '3', type: 'user_input', requestId: 'r', agentId: 'a', question: 'Which size?', responded: true, answer: 'Large', timestamp: '' }]);
    expect(host.textContent).toContain('Which colour?Teal');
    expect(host.textContent!.split('Which size?')).toHaveLength(2);
  });
});
