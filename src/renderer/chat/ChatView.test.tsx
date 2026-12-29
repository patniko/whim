// @vitest-environment happy-dom
import React, { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent, ChatMessage } from '../../shared/chat-types';
import type { AgentPendingInteractions } from '../../shared/ipc-contract';
import type { ChatHistoryPage } from '../../shared/paging';
import { replayBufferedEvents } from './chat-events';
import { ChatView } from './ChatView';

type ListProps = React.ComponentProps<typeof import('./MessageList').MessageList>;
const captured = vi.hoisted(() => ({ list: undefined as unknown }));
vi.mock('./MessageList', () => ({
  MessageList: (props: unknown) => { captured.list = props; return null; },
}));
vi.mock('./tiles/WorkingIndicator', () => ({ WorkingIndicator: () => null }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let root: Root;
let host: HTMLDivElement;
let history: Map<string, ReturnType<typeof deferred<ChatHistoryPage>>>;
let listeners: Map<string, Set<(data: never) => void>>;
let frames: Map<number, FrameRequestCallback>;
let pending: AgentPendingInteractions;
let api: ReturnType<typeof createApi>;

const list = () => captured.list as ListProps;
const rows = () => list().messages;
const worker = (status: string) => ({ status, source: 'sdk', selectedText: '', yoloMode: false, sandboxed: false, model: 'm1' });
const page = (items: ChatMessage[] = [], rest: Partial<ChatHistoryPage> = {}): ChatHistoryPage =>
  ({ items, total: items.length, watermark: 0, nextCursor: null, ...rest });

function createApi() {
  const on = (channel: string) => (callback: (data: never) => void) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel)!.add(callback);
    return () => { listeners.get(channel)!.delete(callback); };
  };
  return {
    getAgentHistoryPage: vi.fn((agentId: string) => history.get(agentId)!.promise),
    getPendingInteractions: vi.fn(async () => pending),
    getAgent: vi.fn(async (_agentId: string): Promise<unknown> => worker('running')),
    getAgentWorkingDir: vi.fn(async () => null),
    getAgentRemoteState: vi.fn(async () => ({ enabled: false, remoteSteerable: false })),
    getSetting: vi.fn(async (key: string) => key === 'workspace_root' ? '/workspace' : null),
    listModels: vi.fn(async () => [{ id: 'm1' }, { id: 'm2' }]),
    selectFolder: vi.fn(async () => ({ path: '/elsewhere' })),
    selectWorkspace: vi.fn(),
    getPathForFile: (file: File) => `/files/${file.name}`,
    quickLaunchAgent: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ agentId: 'b' })),
    sendChatMessage: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({})),
    abortAgent: vi.fn(async () => {}),
    approveAgent: vi.fn(async () => {}),
    respondToElicitation: vi.fn(async () => {}),
    onChatEvent: (agentId: string, callback: (data: never) => void) => on(`chat:${agentId}`)(callback),
    onAgentStatusChanged: on('status'),
    onAgentYoloChanged: on('yolo'),
    onAgentRemoteChanged: on('remote'),
    onCanvasContentUpdated: on('canvas'),
    subagentAPI: {
      read: vi.fn(async () => ({
        agentId: 'child', name: 'explore', displayName: 'Explorer', description: '', agentType: 'explore', status: 'running',
        startedAt: 0, progress: { toolCallsCompleted: 0, totalInputTokens: 0, totalOutputTokens: 0 },
        streamingContent: '', turns: [], toolCalls: [],
      })),
      write: vi.fn(async () => ({ success: false, error: 'E_TASK_GONE' })),
      cancel: vi.fn(async () => ({ success: false, error: 'E_TASK_GONE' })),
      onChanged: on('subagent'),
    },
  };
}

beforeEach(() => {
  history = new Map([['a', deferred()], ['b', deferred()]]);
  listeners = new Map();
  frames = new Map();
  pending = { approvals: [], userInputs: [], elicitations: [], sandboxBlocks: [] };
  api = createApi();
  let next = 0;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal('whimAPI', api);
  vi.spyOn(console, 'error').mockImplementation(() => {});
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

const onClose = vi.fn();
const render = (agentId?: string) => act(async () => root.render(<StrictMode>
  <ChatView agentId={agentId} agentPrompt={agentId && `prompt ${agentId}`} agentStatus="running"
    onClose={onClose} onOpenCli={() => {}} />
</StrictMode>));
const open = async (agentId: string, items: ChatMessage[] = [], rest: Partial<ChatHistoryPage> = {}) => {
  await render(agentId);
  await act(async () => history.get(agentId)!.resolve(page(items, rest)));
};
const announce = (channel: string, data: unknown) => act(() => listeners.get(channel)!.forEach(callback => callback(data as never)));
const emit = (agentId: string, event: ChatEvent) => announce(`chat:${agentId}`, event);
const assistantText = () => rows().filter(message => message.type === 'assistant').map(message => message.content);

const control = (label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const box = () => host.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!;
const alertText = () => host.querySelector('[role="alert"] span')?.textContent;
const click = (element: Element | null | undefined) => act(async () => { (element as HTMLElement).click(); });
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text);
  box().dispatchEvent(new Event('input', { bubbles: true }));
});
const enter = (init: KeyboardEventInit = {}) => act(async () => {
  box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }));
});
const attach = (name: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], name)] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
});

describe('chat event/history races', () => {
  it('drops live text that the loaded history already contains', async () => {
    await render('a');
    emit('a', { type: 'assistant.message_delta', messageId: 'message', eventId: 'delta-1', delta: 'snapshot text' });
    emit('a', { type: 'assistant.message', messageId: 'message', sequence: 5, content: 'snapshot text' });
    const saved: ChatMessage = { id: 'assistant:message', type: 'assistant', content: 'snapshot text', isStreaming: false, timestamp: 't' };
    await act(async () => history.get('a')!.resolve(page([saved], { watermark: 5 })));
    emit('a', { type: 'assistant.message', messageId: 'message', sequence: 5, content: 'snapshot text' });
    expect(rows().filter(message => message.type === 'assistant')).toEqual([saved]);
  });

  it('retains history-load deltas, then replaces the same streaming row with final content', async () => {
    await render('a');
    emit('a', { type: 'assistant.message_delta', delta: 'par' });
    emit('a', { type: 'assistant.message_delta', delta: 'tial' });
    await act(async () => history.get('a')!.resolve(page()));
    const streaming = rows().find(message => message.type === 'assistant')!;
    expect(streaming).toMatchObject({ content: 'partial', isStreaming: true });
    emit('a', { type: 'assistant.message', content: 'partial final' });
    expect(rows().filter(message => message.type === 'assistant')).toEqual([
      { ...streaming, content: 'partial final', isStreaming: false },
    ]);
  });

  it('flushes delta/final/error in one React turn, and a late status does not undo the error', async () => {
    const details = deferred<unknown>();
    api.getAgent.mockReturnValue(details.promise);
    await render('a');
    act(() => {
      const [event] = listeners.get('chat:a')! as unknown as Set<(event: ChatEvent) => void>;
      event({ type: 'assistant.message_delta', delta: 'first ' });
      event({ type: 'assistant.message_delta', delta: 'answer' });
      event({ type: 'assistant.message', content: 'first answer' });
      event({ type: 'assistant.message_delta', delta: 'second answer' });
      event({ type: 'session.error', message: 'Synthetic failure' });
    });
    await act(async () => { history.get('a')!.resolve(page()); details.resolve(worker('running')); });
    expect(assistantText()).toEqual(['first answer', 'second answer']);
    expect(rows().every(message => !('isStreaming' in message) || !message.isStreaming)).toBe(true);
    expect(rows()[rows().length - 1]).toMatchObject({ eventType: 'error' });
    expect(control('Stop')).toBeNull();
  });

  it('keeps everything that arrived when history cannot be loaded, and says so in plain words', async () => {
    await render('a');
    emit('a', { type: 'assistant.message_delta', delta: 'preserved' });
    emit('a', { type: 'approval.needed', agentId: 'a', requestId: 'r', permissionKind: 'read' });
    emit('a', { type: 'approval.resolved', requestId: 'r', approved: false });
    emit('a', { type: 'session.idle' });
    await act(async () => history.get('a')!.reject(new Error('Synthetic history failure')));
    expect(rows()[0]).toMatchObject({ message: "This worker's earlier messages aren't available." });
    expect(rows().find(message => message.type === 'assistant')).toMatchObject({ content: 'preserved', isStreaming: false });
    expect(rows().find(message => message.type === 'approval')).toMatchObject({ responded: true, approved: false });
    expect(rows()[rows().length - 1]).toMatchObject({ type: 'session_event', eventType: 'completed' });
  });

  it('cancels stale frames, history replies and callbacks on agent switches', async () => {
    await render('a');
    const [stale] = listeners.get('chat:a')! as unknown as Set<(event: ChatEvent) => void>;
    emit('a', { type: 'assistant.message_delta', delta: 'stale pending output' });
    const staleFrame = [...frames.values()][0];
    await render('b');
    act(() => {
      staleFrame(16);
      stale({ type: 'assistant.message', content: 'stale final' });
    });
    await act(async () => history.get('a')!.resolve(page([
      { id: 'stale', type: 'assistant', content: 'stale history', isStreaming: false, timestamp: '' }])));
    await act(async () => history.get('b')!.resolve(page()));
    emit('b', { type: 'assistant.message', content: 'current' });
    expect(assistantText()).toEqual(['current']);
    expect(listeners.get('chat:a')!.size).toBe(0);
    expect(frames.size).toBe(0);
  });

  it.each([true, false])('keeps the output so far when stopped (history loaded: %s)', async loaded => {
    await render('a');
    if (loaded) await act(async () => history.get('a')!.resolve(page()));
    emit('a', { type: 'assistant.message_delta', delta: 'before stopping' });
    await click(control('Stop'));
    emit('a', { type: 'session.idle' });
    await act(async () => history.get('a')!.resolve(page()));
    expect(rows().find(message => message.type === 'assistant')).toMatchObject({ content: 'before stopping', isStreaming: false });
    expect(rows().filter(message => message.type === 'session_event')).toEqual([
      expect.objectContaining({ eventType: 'stopped' })]);
    expect(rows()[rows().length - 1]).toMatchObject({ eventType: 'stopped' });
    expect(control('Stop')).toBeNull();
  });

  it('takes "Stopped" back when the worker could not be stopped', async () => {
    api.abortAgent.mockRejectedValue(new Error('offline'));
    pending.approvals.push({ agentId: 'a', requestId: 'r', permissionKind: 'shell' });
    await open('a');
    await click(control('Stop'));
    expect(rows().some(message => message.type === 'session_event')).toBe(false);
    expect(rows().find(message => message.type === 'approval')).toMatchObject({ responded: false });
    expect(control('Stop')).not.toBeNull();
  });

  it('does not erase a queued follow-up when a history snapshot replaces the seed', async () => {
    await render('a');
    await type('queued follow-up');
    await enter();
    await act(async () => history.get('a')!.resolve(page([
      { id: 'user:1', type: 'user', content: 'prompt a', timestamp: '' },
      { id: 'assistant:1', type: 'assistant', content: 'older answer', isStreaming: false, timestamp: '' },
    ])));
    expect(rows().filter(message => message.type === 'user').map(message => message.content))
      .toEqual(['prompt a', 'queued follow-up']);
  });

  it('notices when the worker is stopped from another window', async () => {
    await open('a');
    expect(control('Stop')).not.toBeNull();
    announce('status', { agentId: 'other', status: 'failed' });
    expect(control('Stop')).not.toBeNull();
    announce('status', { agentId: 'a', status: 'failed' });
    expect(control('Stop')).toBeNull();
  });

  it('stops listening when it closes', async () => {
    await open('a');
    act(() => root.render(null));
    expect([...listeners.values()].reduce((count, callbacks) => count + callbacks.size, 0)).toBe(0);
  });
});

describe('sending', () => {
  it('starts one worker with everything chosen in the new chat', async () => {
    const launch = deferred<unknown>();
    api.quickLaunchAgent.mockReturnValue(launch.promise);
    await render();
    await attach('plan.txt');
    await click(control('Folder for this worker: workspace'));
    await click([...host.querySelectorAll('button')].find(button => button.textContent!.includes('YOLO')));
    await act(async () => {
      const model = host.querySelector('select')!;
      model.value = 'm2';
      model.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await type('@coder build it');
    await enter();

    await type('and test it');
    await enter();
    expect(api.quickLaunchAgent).toHaveBeenCalledOnce();
    expect(api.quickLaunchAgent).toHaveBeenCalledWith('build it', 'coder', {
      model: 'm2', yolo: true, workingDirectory: '/elsewhere', attachments: [{ path: '/files/plan.txt', displayName: 'plan.txt' }],
    });
    expect(api.selectWorkspace).not.toHaveBeenCalled();
    expect(box().value).toBe('and test it');

    await act(async () => launch.resolve({ agentId: 'b' }));
    await enter();
    expect(api.sendChatMessage).toHaveBeenCalledWith('b', 'and test it', undefined);
    expect(api.quickLaunchAgent).toHaveBeenCalledOnce();
  });

  it('gives the message and its files back when no worker could be started', async () => {
    api.quickLaunchAgent.mockResolvedValue({ error: 'no_workspace' });
    await render();
    await attach('plan.txt');
    await type('build it');
    await enter();
    expect(rows()).toEqual([]);
    expect(box().value).toBe('build it');
    expect(control('Remove plan.txt')).not.toBeNull();
    expect(alertText()).toBe('Choose a workspace folder first.');
  });

  it('shows what it sent once, and what was sent from a terminal or GitHub as well', async () => {
    const answer = deferred<unknown>();
    api.sendChatMessage.mockReturnValue(answer.promise);
    await open('a', [{ id: 'user:old', type: 'user', content: 'build it', timestamp: '', sequence: 1 }], { watermark: 1 });
    await type('and test it');
    await enter();
    // The worker can report the message before the call that sent it returns.
    emit('a', { type: 'user.message', messageId: 'mine', content: 'and test it', sequence: 2 });
    await act(async () => answer.resolve({ messageId: 'mine' }));
    emit('a', { type: 'user.message', messageId: 'theirs', content: 'and ship it', sequence: 3 });
    expect(rows().map(row => [row.id, row.type === 'user' && row.content])).toEqual([
      ['user:old', 'build it'], ['user:mine', 'and test it'], ['user:theirs', 'and ship it'],
    ]);
  });

  it('gives a follow-up back when it is refused, and can still stop the worker', async () => {
    api.sendChatMessage.mockResolvedValue({ error: 'Internal: E_BAD_STATE at Session.send' });
    await open('a');
    await attach('plan.txt');
    await type('one more thing');
    await enter();
    expect(api.sendChatMessage).toHaveBeenCalledWith('a', 'one more thing',
      [{ type: 'file', path: '/files/plan.txt', displayName: 'plan.txt' }]);
    expect(box().value).toBe('one more thing');
    expect(control('Remove plan.txt')).not.toBeNull();
    expect(alertText()).toBe("Your message wasn't sent. It's back in the box.");
    await type('');
    expect(control('Stop')).not.toBeNull();
  });

  it('keeps a half-typed message when the chat is closed and opened again', async () => {
    await open('a');
    await type('half a thought');
    await act(async () => root.render(null));
    await render('a');
    expect(box().value).toBe('half a thought');
    expect(document.activeElement).toBe(box());
    await type('');
  });

  it('does not send while an input method is composing', async () => {
    await open('a');
    await type('にほん');
    await enter({ isComposing: true });
    expect(api.sendChatMessage).not.toHaveBeenCalled();
    await enter();
    expect(api.sendChatMessage).toHaveBeenCalledOnce();
  });
});

describe('prompts the worker is waiting on', () => {
  const approval = { agentId: 'a', requestId: 'live-approval', permissionKind: 'shell', detail: 'npm publish' };

  it('shows each once and answers it by its own id, whatever history says', async () => {
    pending.approvals.push(approval, { ...approval, agentId: 'other', requestId: 'not-mine' });
    pending.elicitations.push({ agentId: 'a', requestId: 'live-form', message: 'Which team?' });
    const saved = { agentId: 'a', responded: false, timestamp: '' };
    await open('a', [
      { ...saved, id: 'form', type: 'elicitation', requestId: 'runtime-form', message: 'Which team?' },
      { ...saved, id: 'old', type: 'approval', requestId: 'long-gone', permissionKind: 'write' },
    ]);
    expect(rows()).toMatchObject([
      { id: 'form', type: 'elicitation', requestId: 'live-form', responded: false },
      { id: 'old', type: 'approval', requestId: 'long-gone', responded: true },
      { type: 'approval', requestId: 'live-approval', detail: 'npm publish', responded: false },
    ]);
    expect(rows()[1]).not.toHaveProperty('approved');

    await type('something else');
    await enter();
    expect(api.sendChatMessage).not.toHaveBeenCalled();
    expect(control('Stop')).not.toBeNull();

    await act(async () => list().onElicitationRespond('live-form', 'accept', { team: 'whim' }));
    expect(api.respondToElicitation).toHaveBeenCalledWith('a', 'live-form', 'accept', { team: 'whim' });
    expect(rows()[0]).toMatchObject({ responded: true, action: 'accept' });
    await type('');
  });

  it('asks again when the answer did not arrive', async () => {
    pending.approvals.push(approval);
    api.approveAgent.mockRejectedValue(new Error('socket hang up'));
    await open('a');
    await act(async () => list().onApprovalRespond('live-approval', true));
    expect(rows().find(message => message.type === 'approval')).toMatchObject({ responded: false });
    expect(alertText()).toBe("Your answer didn't reach the worker. Try again.");
  });
});

describe('sub-agents', () => {
  it('shows when a message or stop fails, and Escape closes only the details', async () => {
    await open('a');
    await act(async () => list().onOpenSubagentDetail!('child'));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const problem = () => dialog.querySelector('[role="alert"]')?.textContent;
    const input = dialog.querySelector('input')!;
    expect(document.activeElement).toBe(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'hurry up');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const button = (text: string) => [...dialog.querySelectorAll('button')].find(item => item.textContent === text);
    await click(button('Send'));
    expect(api.subagentAPI.write).toHaveBeenCalledWith('a', 'child', 'hurry up');
    expect(problem()).toBe("Your message wasn't sent. Try again.");
    expect(input.value).toBe('hurry up');
    await click(button('Stop'));
    expect(api.subagentAPI.cancel).toHaveBeenCalledWith('a', 'child');
    expect(problem()).toBe("This sub-agent couldn't be stopped. Try again.");

    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => { input.dispatchEvent(escape); });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    // The window ignores keys that were already handled. That is what keeps the chat open.
    expect(escape.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(box());
  });

  it('stay running until their own end is reported, even when the call that started them returns at once', () => {
    const start: ChatEvent[] = [
      { type: 'tool.start', toolCallId: 'sub', toolName: 'task', args: {} },
      { type: 'subagent.started', toolCallId: 'sub', name: 'task', displayName: 'Task', description: 'synthetic', agentId: 'child' },
      { type: 'tool.complete', toolCallId: 'sub', result: 'Started in the background', success: true },
    ];
    expect(replayBufferedEvents([], start)).toMatchObject([
      { toolName: '__subagent__', completed: false, args: { agentId: 'child' } }]);
    expect(replayBufferedEvents([], [...start, { type: 'subagent.completed', toolCallId: 'sub', name: 'task', totalTokens: 9 }]))
      .toMatchObject([{ completed: true, success: true, args: { agentId: 'child', totalTokens: 9 } }]);
    // Stopping one is neither a success nor a failure.
    expect(replayBufferedEvents([], [...start, { type: 'subagent.completed', toolCallId: 'sub', name: 'task', cancelled: true }]))
      .toMatchObject([{ completed: true, success: undefined }]);
  });
});

it('looks up what kind of worker it shows when nobody told it', async () => {
  api.getAgent.mockResolvedValue({ ...worker('completed'), selectedText: 'Fix the build', yoloMode: true, sandboxed: true, model: 'm2' });
  await act(async () => root.render(<ChatView agentId="a" onClose={onClose} onOpenCli={() => {}} />));
  await act(async () => history.get('a')!.resolve(page()));
  expect(host.querySelector('h2')!.textContent).toBe('Fix the build');
  expect(host.querySelector('.chat-yolo')!.getAttribute('aria-pressed')).toBe('true');
  expect(host.querySelector('select')!.value).toBe('m2');
  expect(host.textContent).toContain('Sandbox on');
  expect(control('Stop')).toBeNull();
});

it('reads finished answers aloud, but not the text as it arrives', async () => {
  await open('a', [{ id: 'assistant:1', type: 'assistant', content: 'from last time', isStreaming: false, timestamp: '' }]);
  const spoken = () => host.querySelector('[aria-live="polite"]')!.textContent;
  emit('a', { type: 'assistant.message_delta', delta: 'The answer' });
  act(() => [...frames.values()].forEach(frame => frame(16)));
  expect(assistantText()).toContain('The answer');
  expect(spoken()).toBe('');
  emit('a', { type: 'assistant.message', content: 'The answer is 42' });
  emit('a', { type: 'session.idle' });
  expect(spoken()).toBe('The answer is 42');
});
