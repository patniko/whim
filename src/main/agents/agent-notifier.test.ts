import { beforeEach, describe, expect, it, vi } from 'vitest';

const { FakeNotification, state } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('events');
  class FakeNotification extends EventEmitter {
    static shown: FakeNotification[] = [];
    static isSupported() { return true; }
    close = vi.fn();
    constructor(public options: { title: string; body: string; actions?: Array<{ text: string }> }) { super(); }
    show() { FakeNotification.shown.push(this); }
    buttons() { return this.options.actions?.map(({ text }) => text) ?? []; }
    press(text: string) { this.emit('action', { actionIndex: this.buttons().indexOf(text) }); }
  }
  return { FakeNotification, state: { focused: false, panelVisible: false, show: vi.fn() } };
});
vi.mock('electron', () => ({
  Notification: FakeNotification,
  BrowserWindow: { getAllWindows: () => [{ isFocused: () => state.focused, webContents: { send: () => {} } }] },
}));
vi.mock('../window-manager', () => ({
  getMainWindow: () => ({ isVisible: () => state.panelVisible }), showMainWindow: state.show,
}));
import { AgentNotifier } from './agent-notifier';

const notifier = new AgentNotifier();
const prompt = { agentId: 'a1', requestId: 'r1' };
const last = () => FakeNotification.shown.at(-1)!;

beforeEach(() => {
  FakeNotification.shown.length = 0;
  Object.assign(state, { focused: false, panelVisible: false });
  vi.clearAllMocks();
});

describe('notifications about a worker', () => {
  it('open that worker when clicked', () => {
    notifier.showUserInputNotification({ ...prompt, question: 'Which folder?' });
    expect(last().options.body).toBe('Which folder?');
    last().emit('click');
    last().press('Answer');
    expect(state.show.mock.calls).toEqual([[{ agentId: 'a1' }], [{ agentId: 'a1' }]]);
  });

  it('can be approved only when they show everything that would happen', () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const ask = (detail?: string) => notifier.showApprovalNotification({
      ...prompt, permissionKind: 'shell', intention: 'List files', detail, onApprove, onDeny,
    });
    ask('ls -la');
    expect(last().options.body).toBe('List files\nls -la');
    last().press('Approve');
    expect(onApprove).toHaveBeenCalledOnce();

    for (const hidden of [undefined, `echo ${'x'.repeat(200)}`, 'ls\nrm -rf ~', 'ls \u202efr- mr']) {
      ask(hidden);
      expect(last().buttons()).toEqual(['Open', 'Deny']);
    }
    last().press('Deny');
    expect(onDeny).toHaveBeenCalledOnce();
    expect(onApprove).toHaveBeenCalledOnce();
  });

  it('go away once the prompt is answered somewhere else', () => {
    notifier.showSandboxBlockNotification({ ...prompt, kind: 'write', target: '/notes.md' });
    notifier.notifyRenderer('agent:sandbox-resolved', { ...prompt, decision: 'deny' });
    expect(last().close).toHaveBeenCalledOnce();
  });

  it('stay quiet only while the panel is open and whim is in use', () => {
    const ask = () => notifier.showUserInputNotification({ ...prompt, question: '?' });
    state.focused = true; // A canvas has the focus, and the panel is hidden.
    ask();
    expect(FakeNotification.shown).toHaveLength(1);
    state.panelVisible = true;
    ask();
    expect(FakeNotification.shown).toHaveLength(1);
  });
});
