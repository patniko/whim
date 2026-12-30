// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantMessage } from './AssistantMessage';
import { ElicitationTile } from './ElicitationTile';
import { ReasoningTile } from './ReasoningTile';
import { SandboxBlockTile } from './SandboxBlockTile';
import { ToolTile } from './ToolTile';
import { UserInputTile } from './UserInputTile';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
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

const render = (element: React.ReactElement) => act(() => root.render(element));
const button = (text: string) => [...host.querySelectorAll('button')].find(item => item.textContent!.includes(text));
const click = (text: string) => act(() => button(text)!.click());
function fill(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const enter = (input: HTMLInputElement, init: KeyboardEventInit = {}) => act(() => {
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init }));
});

describe('ToolTile', () => {
  it('shows all of a long output, however long it is', () => {
    const result = Array.from({ length: 2000 }, (_, index) => `line ${index}`).join('\n');
    render(<ToolTile toolName="bash" args={{ command: 'make' }} result={result} completed success />);
    expect(host.textContent).not.toContain('line 0');
    click('make');
    expect(host.textContent).toContain('line 9');
    expect(host.textContent).not.toContain('line 10');
    click('Show all 2000 lines');
    expect(host.textContent).toContain('line 1999');
  });

  it('names the files of a patch that arrives as one block of text', () => {
    render(<ToolTile toolName="apply_patch" completed success
      args={'*** Begin Patch\n*** Update File: src\\deep\\a.ts\n-old\n+new\n*** Add File: b.ts\n+x\n*** End Patch'} />);
    expect(button('a.ts')!.textContent).toContain('and 1 more');
    click('a.ts');
    expect(host.querySelector('.diff-remove')!.textContent).toBe('-old\n');
  });
});

it('offers pictures from the web in an answer instead of loading them', () => {
  render(<AssistantMessage content="![Q3 chart](https://evil.example/?secret=42) and ![](chart.png)" isStreaming={false} />);
  expect(host.querySelector('img')).toBeNull();
  expect([...host.querySelectorAll('a')].map(link => [link.textContent, link.getAttribute('href')])).toEqual([
    ['Q3 chart', 'https://evil.example/?secret=42'], ['chart.png', 'chart.png'],
  ]);
});

it('keeps a code block without a language in one scrollable box', () => {
  render(<AssistantMessage content={'Use `npm`:\n\n```\nnpm run build\n```'} isStreaming={false} />);
  expect(host.querySelectorAll('pre')).toHaveLength(1);
  expect(host.querySelector('pre > code')!.textContent).toBe('npm run build\n');
  expect(host.querySelector('p > code')!.textContent).toBe('npm');
});

describe('ElicitationTile', () => {
  it('leaves out what was left blank and sends the rest in the types that were asked for', () => {
    const onRespond = vi.fn();
    render(<ElicitationTile requestId="r" message="Details?" responded={false} onRespond={onRespond} requestedSchema={{
      type: 'object', required: ['name'],
      properties: {
        name: { type: 'string', title: 'Name' }, nickname: { type: 'string', title: 'Nickname' },
        count: { type: 'number', title: 'Count' }, limit: { type: 'integer', title: 'Limit' },
        tags: { type: 'array', title: 'Tags', items: { type: 'string', enum: ['a', 'b'] } },
        notify: { type: 'boolean', title: 'Notify' },
      },
    }} />);
    const field = (label: string) => host.querySelector<HTMLInputElement>(
      `#${CSS.escape([...host.querySelectorAll('label')].find(item => item.textContent!.startsWith(label))!.htmlFor)}`)!;
    fill(field('Name'), 'whim');
    fill(field('Count'), '1.5');
    act(() => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(onRespond).toHaveBeenCalledWith('r', 'accept', { name: 'whim', count: 1.5, notify: false });
  });

  it('shows the address a tool wants opened, and opens it only when agreed to', () => {
    const onRespond = vi.fn();
    const open = vi.fn();
    vi.stubGlobal('open', open);
    const tile = (url: string) => <ElicitationTile requestId="r" message="Sign in" mode="url" url={url} responded={false} onRespond={onRespond} />;
    render(tile('https://example.com/login'));
    expect(host.textContent).toContain('https://example.com/login');
    expect(open).not.toHaveBeenCalled();
    act(() => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(open).toHaveBeenCalledWith('https://example.com/login', '_blank', 'noopener,noreferrer');
    expect(onRespond).toHaveBeenCalledWith('r', 'accept', undefined);

    render(tile('file:///etc/passwd'));
    expect(button('Open link')).toBeUndefined();
  });
});

it('does not send an answer while an input method is composing', () => {
  const onRespond = vi.fn();
  render(<UserInputTile requestId="r" question="Name?" responded={false} onRespond={onRespond} />);
  const input = host.querySelector('input')!;
  fill(input, 'にほん');
  enter(input, { isComposing: true });
  expect(onRespond).not.toHaveBeenCalled();
  enter(input);
  expect(onRespond).toHaveBeenCalledWith('r', 'にほん', true);
});

it('offers to turn the sandbox off on the desktop, but not in a browser, where that is refused', () => {
  const onResolve = vi.fn();
  const tile = <SandboxBlockTile requestId="r" agentId="a" kind="shell" target="make"
    allowedDecisions={['allow-once', 'disable', 'deny']} responded={false} onResolve={onResolve} />;
  render(tile);
  expect(button('Turn off sandbox')).toBeDefined();
  vi.stubGlobal('__whimTransport', 'web');
  render(React.cloneElement(tile, { requestId: 'r2' }));
  expect(button('Turn off sandbox')).toBeUndefined();
  act(() => button("Don't allow")!.click());
  expect(onResolve).toHaveBeenCalledExactlyOnceWith('a', 'r2', 'deny');
});

it('follows streamed thoughts only while the reader is at their end', () => {
  let height = 400;
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
  const stream = (content: string, next: number) => {
    height = next;
    render(<ReasoningTile content={content} isStreaming />);
  };
  stream('a', 400);
  const box = host.querySelector('pre')!;
  stream('ab', 500);
  expect(box.scrollTop).toBe(500);
  box.scrollTop = 40;
  act(() => { box.dispatchEvent(new Event('scroll')); });
  stream('abc', 600);
  expect(box.scrollTop).toBe(40);
});
