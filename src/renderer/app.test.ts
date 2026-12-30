// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SANDBOX_POLICY } from '../shared/ipc-contract';
import type { AgentListAllItem, AgentPendingInteractions, AgentPersona, CanvasCommit, GitSyncStatus } from '../shared/ipc-contract';
import type { SpaceSummary } from '../shared/paging';
import type { CanvasTarget, Skill } from '../shared/types';
import { createWhimAPI } from '../shared/whim-api';
import type { MountCanvasOptions } from './canvas/mount';

/**
 * The real page and shell, with two parts swapped out: the main process, which
 * keeps its files in memory here, and the canvas component, which follows the
 * same contract without a rich text editor.
 */

const editor = vi.hoisted(() => ({
  shown: null as null | (MountCanvasOptions & { base: string; edited: boolean }),
  links: [] as string[],
  /** What each comment says about its worker. */
  threads: [] as Array<{ threadId: string; label: string }>,
}));

vi.mock('./canvas/mount', () => {
  const save = async () => {
    const open = editor.shown;
    if (!open?.edited || open.readOnly) return { success: true };
    const result = await window.whimAPI.writeCanvas(open.spaceId, open.content, open.base);
    if (!result.success) return result;
    Object.assign(open, { base: open.content, edited: false });
    open.onDirtyChange(false);
    return { success: true };
  };
  return {
    mountCanvas: (host: HTMLElement, options: MountCanvasOptions) => {
      editor.shown = { ...options, base: options.content, edited: false };
      host.textContent = options.content;
    },
    async unmountCanvas(saveFirst = true) {
      const result = saveFirst ? await save() : { success: true };
      if (result.success) editor.shown = null;
      return result;
    },
    saveCanvas: save,
    getCanvasContent: () => editor.shown?.content ?? null,
    replaceCanvasContent: (content: string) => {
      if (editor.shown && !editor.shown.readOnly && !editor.shown.edited) Object.assign(editor.shown, { content, base: content });
    },
    appendCanvasLink: (label: string, url: string) => { editor.links.push(`[${label}](${url})`); },
    updateCanvasFrontmatter: () => {},
    toggleCanvasMode: () => ({ mode: 'raw' }),
    getCanvasEditorMode: () => 'rendered',
    setCanvasTheme: () => {}, focusCanvasEditor: () => {}, updateCanvasPresence: () => {}, 
    updateCanvasAgentThreadStatuses: (threads: typeof editor.threads) => { editor.threads = threads; },
    updateCanvasAgentInteractions: () => {}, updateCanvasDecorations: () => {}, updateCanvasAgentUsers: () => {},
  };
});
vi.mock('./canvas/worker-panel-mount', () => ({
  mountCanvasWorkerPanel: () => {}, unmountCanvasWorkerPanel: () => {}, isCanvasChatPaneOpen: () => false, closeCanvasChatPane: () => {},
}));
vi.mock('./chat/mount', () => ({
  mountChat: (host: HTMLElement, { agentId }: { agentId?: string }) => {
    host.innerHTML = '<textarea></textarea>';
    host.dataset.chat = agentId ?? 'new';
  },
  unmountChat: () => { document.getElementById('chat-root')!.replaceChildren(); },
}));

function type(text: string): void {
  Object.assign(editor.shown!, { content: text, edited: true });
  editor.shown!.onDirtyChange(true);
}

// ── The main process ────────────────────────────────────
type Answer = (...args: any[]) => unknown;

let settings: Record<string, unknown>;
let spaces: Map<string, SpaceSummary>;
let files: Map<string, string>;
let workers: AgentListAllItem[];
let agents: AgentPersona[];
let skills: Skill[];
let prompts: AgentPendingInteractions;
let sync: GitSyncStatus;
let versions: Record<string, string>;
let answers: Record<string, Answer>;
/** Every command and message the window sent, in order. */
let sent: Array<[channel: string, ...args: any[]]>;
let listeners: Map<string, Set<(...args: any[]) => void>>;
let unanswered: string[];

const now = '2026-12-01T10:00:00.000Z';
const page = <T>(items: T[]) => ({ items, total: items.length, nextCursor: null });

function addSpace(id: string, content = `# ${id}\n\nText of ${id}.\n`): string {
  spaces.set(id, {
    id, description: id, client: null, due_at: null, due_at_utc: null, recurrence: null, completed_at: null, folder: id,
    source_skill_id: null, status: 'captured', created_at: now, updated_at: now,
  });
  files.set(id, content);
  return content;
}

function addWorker(agentId: string, details: Partial<AgentListAllItem> = {}): void {
  workers.push({
    agentId, sessionId: agentId, spaceId: '__workspace__', status: 'running', summary: '', selectedText: `Request of ${agentId}`,
    quotedText: '', anchor: { textBefore: '', textAfter: '' } as unknown as AgentListAllItem['anchor'], createdAt: now, source: 'sdk',
    pendingApprovalId: null, pendingPermissionKind: null, pendingIntention: null, pendingPath: null,
    personaHandle: null, yoloMode: false, sandboxed: false, runLocation: 'local', ...details,
  });
}

function addSkill(id: string, details: Partial<Skill> = {}): void {
  skills.push({
    id, name: id, description: '', emoji: '', folder: '', filePath: '', schedule: null, schedule_time: null, schedule_day: null,
    next_run_at: null, last_run_at: null, created_at: now, updated_at: now, ...details,
  } as Skill);
}

function resetMain(): void {
  settings = { workspace_root: '/work/notes' };
  spaces = new Map();
  files = new Map();
  workers = [];
  agents = [{ id: 'default-agent', handle: 'agent', instructions: '', model: '', runLocation: 'local' }];
  skills = [];
  prompts = { approvals: [], userInputs: [], elicitations: [], sandboxBlocks: [] };
  sync = { available: false, unavailableReason: 'not-a-repo', branch: null, ahead: 0, behind: 0 };
  versions = {};
  sent = [];
  listeners = new Map();
  unanswered = [];
  answers = usualAnswers();
}

function usualAnswers(): Record<string, Answer> {
  return {
    'storage:status': () => ({ state: 'ready' }),
    'settings:get': (key: string) => settings[key] ?? null,
    'settings:set': (key: string, value: string) => { settings[key] = value; },
    // As in a browser, where the window uses the default shortcuts.
    'hotkeys:get': () => { throw new Error('desktop only'); },
    'hotkeys:toggle-status': () => ({ accelerator: 'CommandOrControl+Shift+Space', registered: true }),
    'profiles:list': () => ({ profiles: [], activeProfileId: null }),
    'window:get-pinned': () => false,
    'canvas-window:get-always-on-top': () => false,
    'app:get-remote-status': () => ({ enabled: false, agents: [] }),
    'update:get-state': () => ({ status: 'idle', currentVersion: '1.0.0' }),
    'workspace:git-status': () => sync,

    'space:list-page': ({ filter, query }: { filter: string; query?: string }) => {
      const found = [...spaces.values()].filter(({ status, description }) =>
        (filter === 'all' || status !== 'done') && (!query || description.toLowerCase().includes(query.toLowerCase())));
      return { ...page(found), counts: { open: found.length, closed: 0 } };
    },
    'space:get': (id: string) => spaces.get(id) ?? null,
    'space:create': ({ body }: { body: string }) => {
      const id = `new-${spaces.size + 1}`;
      addSpace(id, body ? `# ${body}\n` : '# Untitled\n');
      return Object.assign(spaces.get(id)!, { description: body || 'Untitled' });
    },
    'space:update': (id: string, updates: Partial<SpaceSummary>) => Object.assign(spaces.get(id)!, updates),
    'space:delete': (id: string) => files.delete(id) && spaces.delete(id),
    'activity:list-page': () => page([]),
    'activity:stats': () => new Promise(() => {}),

    'agent:list-page': () => ({ ...page(workers), counts: { running: workers.length, waiting: 0, completed: 0, failed: 0 } }),
    'agent:pending-interactions': () => prompts,
    'agent:get': (id: string) => workers.find(({ agentId }) => agentId === id) ?? null,
    'agent:list': () => [],
    'agent:quick-launch': () => {
      addWorker('launched');
      return { agentId: 'launched', sessionId: 'launched' };
    },
    'personas:list': () => agents,
    'personas:save': () => ({ ok: true }),
    'skill:list': () => skills,

    'canvas:read': (id: string) => files.has(id) ? { content: files.get(id) } : { content: '', error: 'This space was deleted.' },
    'canvas:write': (id: string, content: string) => {
      if (!files.has(id)) return { success: false, error: 'This space was deleted. Copy your text to keep it.' };
      files.set(id, content);
      return { success: true };
    },
    'canvas:close': () => ({ success: true }),
    'canvas:get-agent-state': () => [],
    'canvas-artifact:list-all': () => ({ artifacts: [] }),
    'canvas:list-pages': () => ({ pages: [] }),
    'canvas:history': () => ({
      commits: Object.keys(versions).map((sha): CanvasCommit =>
        ({ sha, message: `Save ${sha}`, date: now, relativeDate: `${sha} ago` })),
    }),
    'canvas:preview-version': (_id: string, sha: string) => ({ content: versions[sha] }),
    'canvas:restore': (id: string, sha: string) => {
      files.set(id, versions[sha]);
      return { success: true };
    },
  };
}

function emit(channel: string, ...args: unknown[]): void {
  for (const listener of listeners.get(channel) ?? []) listener({}, ...args);
}

/** Answer a command normally again. */
const resetAnswer = (channel: string) => { answers[channel] = usualAnswers()[channel]; };

/** Answer a command only once the returned function is called. */
function hold(channel: string): () => void {
  const answer = answers[channel];
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  answers[channel] = async (...args) => {
    await released;
    return answer(...args);
  };
  return release;
}

const sentTo = (channel: string) => sent.filter(([name]) => name === channel).map(([, ...args]) => args);
/** The documents that were let go of without writing. */
const released = () => sentTo('canvas:close').filter(([, content]) => content === null).map(([id]) => id);

// ── The window ──────────────────────────────────────────
const html = readFileSync('src/renderer/index.html', 'utf8');
const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
let stopListening: Array<() => void>;

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const box = () => $<HTMLTextAreaElement>('#description-input');
const isShown = (selector: string) => !!$(selector) && !$(selector).closest('.hidden');
const message = () => $('#status-bar').textContent;
/** Let promises, React and module loading catch up. */
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

function press(key: string, options: KeyboardEventInit = {}, target: Element = document.activeElement!): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, code: key === ' ' ? 'Space' : key, bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event;
}

async function write(text: string): Promise<void> {
  box().focus();
  box().value = text;
  box().dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}

async function click(target: string | Element): Promise<void> {
  const element = typeof target === 'string' ? $(target) : target;
  element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  await settle();
}

const tab = (name: string) => click(`.filter-btn[data-filter="${name}"]`);
const labelled = (text: string, within = 'body') => [...$(within).querySelectorAll<HTMLElement>('button, [role="button"]')]
  .find(button => button.textContent!.trim() === text && !button.closest('.hidden'))!;

/** Open a window the way main does: the pane, a canvas or settings window, or the page in a browser. */
async function start(kind: 'pane' | 'canvas' | 'settings' | 'browser' = 'pane'): Promise<void> {
  const url = `http://localhost/${kind === 'canvas' || kind === 'settings' ? `?mode=${kind}` : ''}`;
  (window as any).happyDOM.setURL(url);
  Object.assign(window, { __whimTransport: kind === 'browser' ? 'web' : undefined });
  Object.defineProperty(window, '__whimPerformance', { configurable: true, value: undefined });
  window.whimAPI = createWhimAPI({
    platform: 'darwin',
    invoke: async (channel, ...args) => {
      sent.push([channel, ...args]);
      if (!answers[channel]) {
        unanswered.push(channel);
        throw new Error(`Nothing answers ${channel}`);
      }
      return structuredClone(await answers[channel](...args));
    },
    send: (channel, ...args) => { sent.push([channel, ...args]); },
    on: (channel, listener) => { listeners.set(channel, (listeners.get(channel) ?? new Set()).add(listener as Answer)); },
    removeListener: (channel, listener) => { listeners.get(channel)?.delete(listener as Answer); },
  });
  document.body.innerHTML = body;
  document.body.className = '';
  await import('./app');
  await settle();
  if (kind === 'pane') {
    emit('window:shown', { side: 'right', source: 'hotkey' });
    await settle();
  }
  if (kind === 'settings') await vi.waitFor(() => expect($('#settings-active-title')).not.toBeNull());
}

const load = async (target: CanvasTarget) => {
  emit('canvas-window:load-target', target);
  await settle();
};
const openSpace = (id: string) => load({ kind: 'space', id, title: id });

beforeEach(() => {
  resetMain();
  editor.shown = null;
  editor.links = [];
  // Each test starts the shell again on the same page. Without this, the ones before would still answer its keys.
  stopListening = [];
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target) as Window['addEventListener'];
    vi.spyOn(target as Window, 'addEventListener').mockImplementation((event: string, listener: any, options?: any) => {
      add(event, listener, options);
      stopListening.push(() => target.removeEventListener(event, listener, options));
    });
  }
  vi.spyOn(window, 'close').mockImplementation(() => { sent.push(['window.close']); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const stop of stopListening) stop();
  vi.restoreAllMocks();
  vi.resetModules();
  expect(unanswered).toEqual([]);
});

describe('opening and closing documents', () => {
  it('writes nothing when a document is closed before it has loaded', async () => {
    const content = addSpace('plan');
    await start('canvas');
    const loaded = hold('canvas:read');
    await openSpace('plan');
    await click('#canvas-back');
    loaded();
    await settle();

    expect(sentTo('canvas:write')).toEqual([]);
    expect(released()).toEqual(['plan']);
    expect(files.get('plan')).toBe(content);
    expect(sent).toContainEqual(['window.close']);
  });

  it('saves what was typed, then lets go of the file', async () => {
    addSpace('plan');
    await start('canvas');
    await openSpace('plan');
    type('# plan\n\nNew text.\n');
    await click('#canvas-back');

    expect(files.get('plan')).toBe('# plan\n\nNew text.\n');
    expect(released()).toEqual(['plan']);
  });

  it('opens without agents and skills when those can’t be loaded', async () => {
    addSpace('plan');
    answers['personas:list'] = answers['skill:list'] = () => { throw new Error('offline'); };
    await start('canvas');
    await openSpace('plan');
    expect(editor.shown?.content).toContain('Text of plan.');
  });

  it('says that a space was deleted, and closes', async () => {
    await start('canvas');
    await openSpace('gone');
    expect($('#canvas-message').textContent).toBe('This space was deleted.');
    await click('#canvas-back');
    expect(sent).toContainEqual(['window.close']);
  });

  it('takes a deleted space off the screen, but not text that was never saved', async () => {
    addSpace('plan');
    await start('canvas');
    await openSpace('plan');
    type('Not saved yet');
    emit('space:deleted', { spaceId: 'plan' });
    await settle();
    expect(editor.shown?.content).toBe('Not saved yet');

    Object.assign(editor.shown!, { edited: false }).onDirtyChange(false);
    emit('space:deleted', { spaceId: 'plan' });
    await settle();
    expect(editor.shown).toBeNull();
    expect($('#canvas-message').textContent).toBe('This space was deleted.');
  });

  it('says in a comment why its worker failed, until it is asked again', async () => {
    addSpace('plan');
    await start('canvas');
    await openSpace('plan');
    const worker = { agentId: 'w1', spaceId: 'plan', threadId: 't1' };
    const status = (status: string, summary: string) => emit('agent:status-changed', { ...worker, status, summary });
    status('failed', 'Error: Failed native model HTTP request: error sending request for url (https://api.githubcopilot.com)');
    emit('agent:presence-ended', worker);
    expect(editor.threads).toMatchObject([{ threadId: 't1', label: "Couldn't reach Copilot. Check your connection and try again." }]);

    status('running', '');
    expect(editor.threads).toMatchObject([{ threadId: 't1', label: 'Starting…' }]);
    status('completed', 'Completed');
    emit('agent:presence-ended', worker);
    expect(editor.threads).toEqual([]);
  });

  it('discards a new space nothing was written in', async () => {
    await start('canvas');
    addSpace('new', '# Untitled\n');
    await load({ kind: 'space', id: 'new', title: 'Untitled', isNew: true });
    await click('#canvas-back');
    expect(spaces.has('new')).toBe(false);
  });

  it('keeps a new space that was written in', async () => {
    await start('canvas');
    addSpace('new', '# Untitled\n');
    await load({ kind: 'space', id: 'new', title: 'Untitled', isNew: true });
    type('# Untitled\n\nAn idea');
    await click('#canvas-back');
    expect(files.get('new')).toBe('# Untitled\n\nAn idea');
    // Copilot looks for a due date in it now.
    expect(sentTo('space:update')).toEqual([['new', { body: '# Untitled\n\nAn idea' }]]);
  });

  it('offers only what makes sense for the kind of document', async () => {
    addSpace('plan');
    files.set('__file__%2Fwork%2Freadme.md', '# Readme');
    await start('canvas');
    await openSpace('plan');
    await click('#canvas-menu-btn');
    expect([isShown('#canvas-history-btn'), isShown('#canvas-new-page'), isShown('#canvas-mark-complete')]).toEqual([true, true, true]);

    await load({ kind: 'file', filePath: '/work/readme.md', title: 'Readme' });
    await click('#canvas-menu-btn');
    expect([isShown('#canvas-history-btn'), isShown('#canvas-new-page'), isShown('#canvas-mark-complete')]).toEqual([false, false, false]);
  });

  it('lists the pages of a space and goes back from one', async () => {
    addSpace('plan');
    files.set('__page__plan/venue-ideas', '# Venue ideas');
    answers['canvas:list-pages'] = () => ({ pages: ['venue-ideas'] });
    await start('canvas');
    await openSpace('plan');
    await click('#canvas-menu-btn');
    await click(labelled('Venue ideas'));
    expect(sentTo('canvas-window:open-page')).toEqual([[expect.objectContaining({ kind: 'page', spaceId: 'plan', page: 'venue-ideas' })]]);

    await load({ kind: 'page', spaceId: 'plan', page: 'venue-ideas', title: 'Venue ideas' });
    await click('#canvas-menu-btn');
    await click(labelled('Back to the canvas'));
    expect(sentTo('canvas-window:open')).toEqual([[expect.objectContaining({ kind: 'space', id: 'plan' })]]);
  });
});

describe('version history', () => {
  beforeEach(async () => {
    addSpace('plan', '# plan\n\nNow.\n');
    versions = { monday: '# plan\n\nMonday.\n', friday: '# plan\n\nFriday.\n' };
    await start('canvas');
    await openSpace('plan');
    await click('#canvas-history-btn');
  });
  const version = (sha: string, action: string) => click(`.history-item[data-sha="${sha}"] button:nth-of-type(${action === 'view' ? 1 : 2})`);

  it('shows an earlier version without ever saving it', async () => {
    await version('monday', 'view');
    expect(editor.shown).toMatchObject({ content: '# plan\n\nMonday.\n', readOnly: true });
    await click('#canvas-preview-back');
    expect(editor.shown).toMatchObject({ content: '# plan\n\nNow.\n', readOnly: false });

    await version('friday', 'view');
    await click('#canvas-back');
    expect(files.get('plan')).toBe('# plan\n\nNow.\n');
    expect(sentTo('canvas:write')).toEqual([]);
  });

  it('saves what was typed before showing an earlier version', async () => {
    type('# plan\n\nLater.\n');
    await version('monday', 'view');
    expect(files.get('plan')).toBe('# plan\n\nLater.\n');
    await click('#canvas-preview-back');
    expect(editor.shown?.content).toBe('# plan\n\nLater.\n');
  });

  it('restores one version after another', async () => {
    await version('monday', 'restore');
    expect(editor.shown).toMatchObject({ content: '# plan\n\nMonday.\n', readOnly: false });
    await version('friday', 'view');
    await click('#canvas-preview-restore');
    expect(editor.shown).toMatchObject({ content: '# plan\n\nFriday.\n', readOnly: false });
    expect(isShown('#canvas-preview-banner')).toBe(false);
    expect(files.get('plan')).toBe('# plan\n\nFriday.\n');
  });

  it('can be turned on where there is none', async () => {
    const withHistory = answers['canvas:history'];
    answers['canvas:history'] = () => ({ commits: [], unavailable: 'not-a-repo' });
    answers['workspace:git-init'] = () => ({ error: 'The disk is full.' });
    await click('#canvas-history-close');
    await click('#canvas-history-btn');
    await click(labelled('Turn on version history'));
    expect(message()).toContain('The disk is full.');

    answers['workspace:git-init'] = () => { answers['canvas:history'] = withHistory; return { ok: true }; };
    await click(labelled('Turn on version history'));
    expect($('.history-item')).toBeTruthy();
  });
});

describe('the capture box', () => {
  it('saves what is typed, and keeps the text when that fails', async () => {
    await start();
    answers['space:create'] = () => ({ error: 'write_failed' });
    await write('Book the venue');
    press('Enter');
    await settle();
    expect(box().value).toBe('Book the venue');
    expect(message()).toContain('Your text is still here');

    resetAnswer('space:create');
    press('Enter');
    await settle();
    expect(box().value).toBe('');
    expect([...spaces.values()].map(({ description }) => description)).toEqual(['Book the venue']);
  });

  it('starts an agent from any tab', async () => {
    agents.push({ id: 'r', handle: 'researcher', instructions: '', model: '', runLocation: 'local' });
    await start();
    for (const name of ['open', 'skills', 'agents']) {
      await tab(name);
      await write('@researcher Compare venues');
      press('Enter');
      await settle();
    }
    expect(sentTo('agent:quick-launch').map(([prompt, agent]) => [prompt, agent])).toEqual(Array(3).fill(['Compare venues', 'researcher']));
    expect(sentTo('space:create')).toEqual([]);
  });

  it('asks what an agent should do instead of saving its name', async () => {
    await start();
    await write('@agent ');
    press('Enter');
    await settle();
    expect([sentTo('agent:quick-launch'), sentTo('space:create')]).toEqual([[], []]);
    expect(box().value).toBe('@agent ');
    expect(message()).toContain('Say what @agent should do');
  });

  it('completes a mention with the arrow keys and Enter', async () => {
    agents.push({ id: 'r', handle: 'researcher', instructions: '<img src=x onerror=alert(1)>', model: '', runLocation: 'local' });
    addSkill('recap', { name: '<b>Recap</b>' });
    await start();
    await write('@');
    expect($('#persona-mention-dropdown').querySelector('img, b')).toBeNull();
    press('ArrowDown');
    press('Enter');
    expect(box().value).toBe('@researcher ');
  });

  it('opens an empty canvas when there is nothing to save', async () => {
    await start();
    box().focus();
    press('Enter');
    await settle();
    expect(sentTo('canvas-window:open')).toEqual([[expect.objectContaining({ id: 'new-1', isNew: true })]]);
  });
});

describe('searching', () => {
  beforeEach(async () => {
    addSpace('Venue');
    addSpace('Catering');
    addWorker('w1');
    await start();
    await write('A draft');
    press('Tab', { shiftKey: true });
  });

  it('opens the match for what is in the box now', async () => {
    box().value = 'cater';
    box().dispatchEvent(new Event('input', { bubbles: true }));
    press('Enter');
    await settle();
    expect(sentTo('canvas-window:open')).toEqual([[expect.objectContaining({ id: 'Catering' })]]);
  });

  it('gives the draft back on Escape, and only then hides the pane', async () => {
    await write('cater');
    press('Escape');
    expect(box().value).toBe('A draft');
    expect(sentTo('window:hide')).toEqual([]);

    press('Escape');
    await vi.waitFor(() => expect(sentTo('window:hide')).toHaveLength(1));
  });

  it('ends when another tab is opened', async () => {
    await write('cater');
    await vi.waitFor(() => expect($('#space-list').textContent).not.toContain('Venue'));
    await tab('closed');
    expect($('#space-list').textContent).not.toContain('Catering');
    await tab('open');
    expect(box().value).toBe('A draft');
    expect($('#space-list').textContent).toContain('Venue');
  });
});

describe('keys', () => {
  it('moves from the tabs through the box to the rows and back', async () => {
    addSpace('Venue');
    await start();
    box().focus();
    press('ArrowDown');
    expect(document.activeElement?.textContent).toContain('Venue');
    press('ArrowUp');
    expect(document.activeElement).toBe(box());
    press('ArrowUp');
    expect(document.activeElement).toBe($('.filter-btn[data-filter="open"]'));
    press('ArrowDown');
    expect(document.activeElement).toBe(box());
  });

  it('leaves alone a key that something on top has used', async () => {
    await start();
    const popover = document.body.appendChild(document.createElement('button'));
    popover.addEventListener('keydown', event => event.preventDefault());
    press('Escape', {}, popover);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(sentTo('window:hide')).toEqual([]);
    popover.remove();
  });

  it('closes one thing at a time in a canvas', async () => {
    addSpace('plan');
    await start('canvas');
    await openSpace('plan');
    await click('#canvas-history-btn');
    await click('#canvas-menu-btn');
    press('Escape');
    expect([isShown('#canvas-menu-dropdown'), isShown('#canvas-history-panel')]).toEqual([false, true]);
    press('Escape');
    expect(isShown('#canvas-history-panel')).toBe(false);
    expect(sent).not.toContainEqual(['window.close']);
    press('Escape');
    await settle();
    expect(sent).toContainEqual(['window.close']);
  });

  it('keeps the focus in the help dialog and gives it back', async () => {
    await start();
    $('#help-btn').focus();
    await click('#help-btn');
    expect($('#help-overlay').contains(document.activeElement)).toBe(true);
    expect($('#main-view').inert).toBe(true);
    press('Escape');
    expect(isShown('#help-overlay')).toBe(false);
    expect(document.activeElement).toBe($('#help-btn'));
    expect($('#main-view').inert).toBe(false);
  });
});

describe('showing and hiding the pane', () => {
  const clickAway = async () => {
    sent = [];
    emit('window:request-hide');
    await new Promise(resolve => setTimeout(resolve, 200));
    return { hidden: sentTo('window:hide').length > 0, stays: sentTo('window:keep-open').length > 0 };
  };

  it('hides when it is clicked away from, but not over a draft', async () => {
    await start();
    expect(await clickAway()).toEqual({ hidden: true, stays: false });
    emit('window:shown', { side: 'right', source: 'hotkey' });
    await write('Half a thought');
    expect(await clickAway()).toEqual({ hidden: false, stays: true });
  });

  it('comes back to the chat that was open', async () => {
    addWorker('w1');
    await start();
    emit('main-window:open-agent-chat', { agentId: 'w1' });
    await settle();
    expect(await clickAway()).toEqual({ hidden: false, stays: true });

    emit('window:toggle', { source: 'hotkey' });
    emit('window:shown', { side: 'right', source: 'hotkey' });
    await settle();
    expect(isShown('#chat-view')).toBe(true);
    expect($('#chat-root').dataset.chat).toBe('w1');
  });

  it('leaves a chat behind with its workspace', async () => {
    addWorker('w1');
    await start();
    emit('main-window:open-agent-chat', { agentId: 'w1' });
    await settle();
    emit('workspace:changed', '/work/other');
    await settle();
    expect([isShown('#chat-view'), isShown('#main-view')]).toEqual([false, true]);
  });
});

describe('workers', () => {
  const approval = { agentId: 'w1', requestId: 'r1', permissionKind: 'shell', detail: 'rm -rf <b>build</b>' };

  it('says who is waiting for the user from the start, until it is answered', async () => {
    addWorker('w1');
    prompts.approvals.push(approval as never);
    answers['agent:approve'] = () => ({ ok: true });
    await start();
    expect($('.filter-btn[data-filter="agents"]').getAttribute('aria-label')).toBe('Workers: 1 needs you');

    await tab('agents');
    expect($('#space-list').textContent).toContain('rm -rf <b>build</b>');
    await click(labelled('Approve', '#space-list'));
    expect(sentTo('agent:approve')).toEqual([['w1', 'r1', true]]);
    expect($('.filter-btn[data-filter="agents"]').getAttribute('aria-label')).toBe('Workers');
  });

  it('opens Settings at the agent whose sandbox stopped a worker', async () => {
    addWorker('w1');
    prompts.sandboxBlocks.push({
      agentId: 'w1', requestId: 'r1', spaceId: '__workspace__', threadId: null, source: 'policy', kind: 'network', toolName: 'curl',
      target: 'example.com', allowedDecisions: ['allow-once'], personaHandle: 'agent',
    } as never);
    await start();
    await tab('agents');
    await click($('#space-list .sandbox-block-btn-edit'));
    expect(sentTo('settings-window:open')).toEqual([[{ agent: 'agent' }]]);
  });

  it('opens the pull request of a Copilot cloud agent', async () => {
    addWorker('w1', { source: 'cca', status: 'completed' });
    answers['agent:cloud-status'] = () => ({ status: 'completed', url: 'https://github.com/o/r/pull/7' });
    answers['shell:openExternal'] = () => {};
    await start();
    await tab('agents');
    await click('#space-list [data-row-open]');
    expect(sentTo('shell:openExternal')).toEqual([['https://github.com/o/r/pull/7']]);
  });
});

describe('Git sync', () => {
  it('keeps the counts on its buttons after using them', async () => {
    sync = { available: true, branch: 'main', ahead: 2, behind: 1 };
    answers['workspace:git-push'] = () => ({ ok: true });
    await start();
    await click('#git-sync-push');
    expect($('#git-sync-ahead-count').textContent).toBe('2');
    expect($('#git-sync-behind-count').textContent).toBe('1');
    expect(message()).toBe('Pushed.');
  });

  it('says nothing about syncing in a workspace that is not set up for it', async () => {
    await start();
    expect(isShown('#git-sync-bar')).toBe(false);
    emit('workspace:git-sync-changed', { available: false, unavailableReason: 'detached-head', branch: null, ahead: 0, behind: 0 });
    expect(isShown('#git-sync-bar')).toBe(true);
    expect($('#git-sync-status').textContent).toContain('no Git branch is checked out');
  });

  it('says when Git failed in the background', async () => {
    sync = { available: true, branch: 'main', ahead: 0, behind: 0, problem: "Git couldn't reach the remote." };
    await start();
    expect($('#git-sync-status').textContent).toBe("Git couldn't reach the remote.");
  });

  it('starts a worker when both sides changed', async () => {
    sync = { available: true, branch: 'main', ahead: 2, behind: 1 };
    answers['workspace:git-pull'] = () => ({ error: 'diverged', conflict: true });
    await start();
    await click('#git-sync-pull');
    expect(sentTo('agent:quick-launch')).toHaveLength(1);
    await click(labelled('Open', '#status-bar'));
    expect($('#chat-root').dataset.chat).toBe('launched');
  });
});

describe('the quick start', () => {
  it('gives the keyboard back when its shortcut recording is left', async () => {
    settings = {};
    await start();
    expect(isShown('#tour-view')).toBe(true);
    await click('#tour-hotkey-chip');
    await click('#tour-hotkey-skip');
    expect(press('a').defaultPrevented).toBe(false);
  });
});

describe('setup', () => {
  const options = () => [...$<HTMLSelectElement>('#welcome-model-select').options].map(({ text }) => text);
  const startButton = () => $<HTMLButtonElement>('#welcome-start-btn');

  beforeEach(() => {
    settings = { quick_start_completed: '1' };
    answers['auth:get-state'] = () => ({ signedIn: true, login: 'octo', host: null, source: 'sign-in' });
    answers['workspace:select'] = () => ({ selected: true, path: '/work/notes' });
    // So that a test can skip the time between two attempts.
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['stays empty', 'Copilot returned no models', () => ({ models: [], error: 'Copilot returned no models for this GitHub account.' })],
    ['never arrives', 'Check your connection', () => new Promise(() => {})],
  ])('can be finished when the list of models %s', async (_what, reason, answer) => {
    answers['models:list-detailed'] = answer;
    await start();
    await click('#welcome-workspace-btn');
    expect(startButton().disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(options()).toEqual(['Default model']);
    expect($('#welcome-model-hint').textContent).toContain(reason);
    await click(startButton());
    expect(sentTo('settings:set')).toContainEqual(['model', '']);
    expect(isShown('#main-view')).toBe(true);
  });

  it('keeps a model chosen earlier when the list stays empty', async () => {
    settings.model = 'gpt-large';
    answers['models:list-detailed'] = () => ({ models: [], error: null });
    await start();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(options()).toEqual(['Default model', 'gpt-large']);
    expect($<HTMLSelectElement>('#welcome-model-select').value).toBe('gpt-large');
  });

  it('offers the default model above the list and preselects one from it', async () => {
    answers['models:list-detailed'] = () => ({ models: [{ id: 'gpt-large', name: 'GPT Large' }, { id: 'gpt-small', name: 'GPT Small' }], error: null });
    await start();
    await click('#welcome-workspace-btn');
    expect(options()).toEqual(['Default model', 'GPT Large', 'GPT Small']);
    expect($<HTMLSelectElement>('#welcome-model-select').value).toBe('gpt-large');

    $<HTMLSelectElement>('#welcome-model-select').value = '';
    $('#welcome-model-select').dispatchEvent(new Event('change', { bubbles: true }));
    expect(startButton().disabled).toBe(false);
  });

  it('goes on once main answers again after leaving a workspace', async () => {
    settings.workspace_root = '/work/notes';
    await start();
    let refused = 0;
    answers['auth:get-state'] = () => {
      if (refused++ === 0) throw new Error('The workspace is changing');
      return { signedIn: false, login: null, host: null, source: null };
    };
    emit('workspace:changed', null);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(isShown('#welcome-signin-btn')).toBe(true);
  });
});

describe('the settings window', () => {
  beforeEach(() => {
    // Node's own localStorage hides the page's, and does not work without a file.
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    Object.assign(answers, {
      'fonts:list': () => [],
      'export-destinations:list': () => [],
      'models:list-detailed': () => ({ models: [], error: null }),
      'sandbox:get-default': () => DEFAULT_SANDBOX_POLICY,
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('goes where it was asked to open', async () => {
    await start('settings');
    expect([isShown('#settings-overlay'), isShown('#main-view')]).toEqual([true, false]);
    emit('settings-window:refresh', { tab: 'hotkeys' });
    await settle();
    expect($('#settings-active-title').textContent).toBe('Shortcuts');
  });

  it('closes on Escape, unless a form in it has edits', async () => {
    await start('settings');
    emit('settings-window:refresh', { agent: 'agent' });
    await settle();
    const instructions = $<HTMLTextAreaElement>('.persona-form textarea');
    instructions.value = 'Be brief.';
    instructions.dispatchEvent(new Event('input', { bubbles: true }));
    press('Escape', {}, document.body);
    await settle();
    expect(sent).not.toContainEqual(['window.close']);
    expect($('#settings-status').textContent).toContain('Save or cancel');

    await click(labelled('Cancel', '.persona-form'));
    press('Escape', {}, document.body);
    await settle();
    expect(sent).toContainEqual(['window.close']);
  });
});
