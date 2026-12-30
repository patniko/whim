import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Ellipsis, GitBranch } from 'lucide-react';
import type { WebRemoteEvent } from '../main/web/event-hub';
import type { AgentListAllItem, AgentPersona, GitSyncStatus } from '../shared/ipc-contract';
import type { ActivityRow } from '../shared/activity-types';
import type { ActivityPage, AgentPage, SpacePage, SpaceSummary } from '../shared/paging';
import { startTiming } from '../renderer/performance';
import { CanvasScreen } from './canvas';
import { WorkerScreen } from './chat';
import { WebRemoteClient, WebRemoteError } from './lib/client';
import { explain, explainResult } from './lib/explain';
import { applyPromptEvent, pendingPrompts, type Prompt } from './lib/interactions';
import { alertForEvent, alertState, turnOnAlerts } from './lib/notifications';
import { reloadWhenSafe, WORKSPACE_CHANGED } from './lib/reload';
import { useList } from './lib/use-list';
import { activityId, ActivityView, spaceId, SpacesView } from './spaces';
import { OfflineNote, useWhim, WhimContext, type Whim } from './whim';
import { workerId, WorkersView } from './workers';

const finishShell = startTiming('startup.shell');
const finishCapture = startTiming('startup.capture');

/** How often to look for whim while the first connection doesn't work. */
const RETRY_MS = 5_000;

type SignIn = { state: 'checking' | 'signed-in' } | { state: 'signed-out' | 'unreachable'; message: string };

export function App() {
  const client = useMemo(() => new WebRemoteClient(), []);
  const [signIn, setSignIn] = useState<SignIn>({ state: 'checking' });
  const token = useRef(new URLSearchParams(window.location.search).get('token'));

  const start = useCallback(async () => {
    // The token only signs this browser in, so don't leave it in the address or the history.
    window.history.replaceState(null, '', window.location.pathname);
    let message = '';
    try {
      if (token.current) {
        try {
          await client.pair(token.current);
          token.current = null;
          return setSignIn({ state: 'signed-in' });
        } catch (error) {
          if ((error as WebRemoteError).code === 'offline') throw error;
          // An old QR code doesn't sign out a browser that is still signed in.
          token.current = null;
          message = (error as Error).message;
        }
      }
      setSignIn(await client.checkSession() ? { state: 'signed-in' } : { state: 'signed-out', message });
    } catch (error) {
      setSignIn({ state: 'unreachable', message: (error as Error).message });
    }
  }, [client]);

  useEffect(() => {
    finishShell();
    void start();
  }, [start]);

  const unreachable = signIn.state === 'unreachable';
  useEffect(() => {
    if (!unreachable) return;
    const timer = window.setInterval(() => void start(), RETRY_MS);
    return () => window.clearInterval(timer);
  }, [unreachable, start]);

  const signedOut = useCallback((message: string) => setSignIn({ state: 'signed-out', message }), []);

  switch (signIn.state) {
    case 'signed-in': return <Main client={client} onSignedOut={signedOut} />;
    case 'signed-out': return <SignInForm client={client} message={signIn.message} onDone={() => setSignIn({ state: 'signed-in' })} />;
    case 'checking': return <main className="welcome"><div className="brand">whim</div><p>Connecting…</p></main>;
    case 'unreachable': return (
      <main className="welcome">
        <div className="brand">whim</div>
        <p role="alert">{signIn.message}</p>
        <button className="primary" onClick={() => void start()}>Try again</button>
      </main>
    );
  }
}

function SignInForm({ client, message, onDone }: { client: WebRemoteClient; message: string; onDone: () => void }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(message);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await client.pair(token.trim());
      onDone();
    } catch (failure) {
      setError((failure as Error).message);
      setBusy(false);
    }
  }

  return (
    <main className="welcome">
      <div className="brand">whim</div>
      <p>On your computer, open whim and go to Settings → Remote. Scan the QR code there, or enter the pairing token.</p>
      <form className="stack" onSubmit={submit}>
        <input value={token} onChange={(event) => setToken(event.target.value)} aria-label="Pairing token" placeholder="Pairing token"
          autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy || !token.trim()}>{busy ? 'Connecting…' : 'Connect'}</button>
      </form>
    </main>
  );
}

const TABS = { spaces: 'Spaces', workers: 'Workers', activity: 'Activity' };
type Tab = keyof typeof TABS;
type Screen = { key: number; documentId?: string; title?: string; agentId?: string };

function Main({ client, onSignedOut }: { client: WebRemoteClient; onSignedOut: (message: string) => void }) {
  const [tab, setTab] = useState<Tab>('spaces');
  const [query, setQuery] = useState('');
  const [online, setOnline] = useState(true);
  const [resyncs, resync] = useReducer((count: number) => count + 1, 0);
  const [agents, setAgents] = useState<AgentPersona[]>([]);
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const [git, setGit] = useState<GitSyncStatus | null>(null);
  const [notice, setNotice] = useState('');
  /** Screens on top of the lists, each covering the one before. */
  const [screens, setScreens] = useState<Screen[]>([]);
  const nextKey = useRef(0);
  const listeners = useRef(new Set<(event: WebRemoteEvent) => void>()).current;

  const spaces = useList<SpaceSummary, SpacePage>(useCallback((cursor) => client.invoke('space:list-page',
    query.trim() ? { cursor, filter: 'all', query: query.trim() } : { cursor, filter: 'open' }), [client, query]), spaceId, resyncs);
  const workers = useList<AgentListAllItem, AgentPage>(
    useCallback((cursor) => client.invoke('agent:list-page', { cursor }), [client]), workerId, resyncs);
  const activity = useList<ActivityRow, ActivityPage>(
    useCallback((cursor) => client.invoke('activity:list-page', { cursor, ...startOfDayAndWeek() }), [client]), activityId, resyncs);

  const attempt = useCallback(async (whatFailed: string, action: () => Promise<unknown>) => {
    try {
      const { error } = (await action() ?? {}) as { error?: unknown };
      if (typeof error !== 'string') return true;
      setNotice(explainResult(error, whatFailed));
    } catch (error) {
      setNotice(explain(error, whatFailed));
    }
    return false;
  }, []);

  const loadGit = useCallback(async () => {
    try {
      setGit(await client.invoke('workspace:git-status'));
    } catch (error) {
      console.warn('[web] Sync status could not be loaded:', error);
    }
  }, [client]);

  /** What happens while the list of prompts loads, which it may not include yet. */
  const meanwhile = useRef<WebRemoteEvent[] | null>(null);
  useEffect(() => {
    const events: WebRemoteEvent[] = [];
    meanwhile.current = events;
    void attempt('Could not check whether a worker needs you.', async () => {
      const { result, seq } = await client.invokeAt('agent:pending-interactions');
      setPrompts(events.filter((event) => event.seq > seq)
        .reduce((list, { channel, payload }) => applyPromptEvent(list, channel, payload), pendingPrompts(result)));
    }).then(() => { if (meanwhile.current === events) meanwhile.current = null; });
    void attempt('Could not load your agents.', async () => setAgents(await client.invoke('personas:list')));
    void loadGit();
  }, [client, attempt, loadGit, resyncs]);

  function refreshLists() {
    spaces.refresh();
    workers.refresh();
    activity.refresh();
  }
  // Lists behind another screen only have to be current when they show again.
  const covered = screens.length > 0;
  const wasCovered = useRef(covered);
  useEffect(() => {
    if (wasCovered.current && !covered) refreshLists();
    wasCovered.current = covered;
  });

  function onEvent(event: WebRemoteEvent) {
    const { channel, payload } = event;
    meanwhile.current?.push(event);
    setPrompts((list) => applyPromptEvent(list, channel, payload));
    alertForEvent(channel, payload);
    // The answer tells the client which workspace whim shows now.
    if (channel === 'workspace:changed') client.checkSession().catch(() => { /* checked again when whim is back */ });
    if (channel === 'workspace:committed') void loadGit();
    if (channel === 'workspace:git-sync-changed') setGit(payload as GitSyncStatus);
    if (!covered && (channel.startsWith('space:') || channel.startsWith('agent:'))) refreshLists();
    listeners.forEach((listener) => listener(event));
  }
  const latestOnEvent = useRef(onEvent);
  latestOnEvent.current = onEvent;

  useEffect(() => {
    finishCapture();
    return client.connect({
      onEvent: (event) => latestOnEvent.current(event),
      onOnline: (isOnline) => {
        setOnline(isOnline);
        if (isOnline) resync();
      },
      onResync: resync,
      onSignedOut: () => onSignedOut('This browser was signed out. Connect it again to go on.'),
      onWorkspaceChanged: () => reloadWhenSafe(WORKSPACE_CHANGED),
    });
  }, [client, onSignedOut]);

  const shown = useRef(screens);
  shown.current = screens;
  const open = useCallback((screen: Omit<Screen, 'key'>) => {
    const isAt = (fromTop: number) => {
      const other = shown.current[shown.current.length - fromTop];
      return other?.documentId === screen.documentId && other?.agentId === screen.agentId;
    };
    if (isAt(1)) return;
    // Back to where the user came from, which saves what is open now.
    if (isAt(2)) window.history.back();
    else setScreens((stack) => [...stack, { ...screen, key: nextKey.current++ }]);
  }, []);
  const close = useCallback((key: number) => setScreens((stack) => stack.filter((screen) => screen.key !== key)), []);

  // These never change. Links and players in a text would start over if they did.
  const actions = useMemo(() => ({
    attempt,
    notify: setNotice,
    subscribe: (listener: (event: WebRemoteEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dismiss: (requestId: string) => setPrompts((list) => list.filter((prompt) => prompt.requestId !== requestId)),
    openCanvas: (documentId: string, title?: string) => open({ documentId, title }),
    openWorker: (agentId: string) => open({ agentId }),
  }), [attempt, listeners, open]);
  const whim = useMemo<Whim>(
    () => ({ client, online, resyncs, agents, prompts, ...actions }), [client, online, resyncs, agents, prompts, actions]);

  return (
    <WhimContext value={whim}>
      <div className="app" inert={covered}>
        <div className="top">
          <Topbar git={git} onSignedOut={onSignedOut} onSynced={loadGit} />
          <nav className="tabs" aria-label="Sections">
            {(Object.keys(TABS) as Tab[]).map((name) => (
              <button key={name} className={tab === name ? 'active' : ''} aria-current={tab === name ? 'page' : undefined} onClick={() => setTab(name)}>
                {TABS[name]} {name === 'workers' && prompts.length > 0 && <span className="badge">{prompts.length}</span>}
              </button>
            ))}
          </nav>
        </div>
        <main>
          {tab === 'spaces' && <SpacesView query={query} onQuery={setQuery} list={spaces} workers={workers} />}
          {tab === 'workers' && <WorkersView list={workers} />}
          {tab === 'activity' && <ActivityView list={activity} />}
        </main>
      </div>
      {screens.map(({ key, documentId, title, agentId }, index) => (
        <div key={key} inert={index < screens.length - 1}>
          {documentId !== undefined && <CanvasScreen documentId={documentId} title={title} onClose={() => close(key)} />}
          {agentId !== undefined && <WorkerScreen agentId={agentId} onClose={() => close(key)} />}
        </div>
      ))}
      {notice && (
        <div className="notice" role="alert">
          <span>{notice}</span> <button onClick={() => setNotice('')}>OK</button>
        </div>
      )}
    </WhimContext>
  );
}

function Topbar({ git, onSignedOut, onSynced }: {
  git: GitSyncStatus | null;
  onSignedOut: (message: string) => void;
  onSynced: () => Promise<void>;
}) {
  const { client, attempt, notify } = useWhim();
  const [alerts, setAlerts] = useState(alertState);
  const [syncing, setSyncing] = useState(false);

  async function sync(whatFailed: string, channel: 'workspace:git-pull' | 'workspace:git-push') {
    setSyncing(true);
    await attempt(whatFailed, () => client.invoke(channel));
    await onSynced();
    setSyncing(false);
  }

  async function signOut() {
    if (!confirm('Sign out? To connect this browser again, you need the QR code or pairing token from Settings.')) return;
    if (await attempt('Could not sign out.', () => client.signOut())) {
      sessionStorage.clear();
      onSignedOut('');
    }
  }

  return (
    <header className="topbar">
      <span className="brand">whim</span>
      {git?.available && (
        <div className="git">
          <span className="hint branch"><GitBranch size={13} aria-hidden /> <span>{git.branch || 'no branch'}</span></span>
          {git.behind > 0 && <button disabled={syncing} title="Get new changes from the shared copy"
            onClick={() => void sync('Could not pull.', 'workspace:git-pull')}>Pull {git.behind}</button>}
          {git.ahead > 0 && <button disabled={syncing} title="Send your changes to the shared copy"
            onClick={() => void sync('Could not push.', 'workspace:git-push')}>Push {git.ahead}</button>}
        </div>
      )}
      <button className="icon-btn more" popoverTarget="more" aria-label="More"><Ellipsis size={20} aria-hidden /></button>
      <div className="card menu" id="more" popover="auto" onClick={(event) => event.currentTarget.hidePopover?.()}>
        {alerts !== 'on' && <button onClick={() => void turnOnAlerts().then((reason) => {
          setAlerts(alertState());
          if (reason) notify(reason);
        })}>Turn on alerts</button>}
        <button onClick={() => void signOut()}>Sign out</button>
      </div>
      <OfflineNote />
    </header>
  );
}

/** Where today and this week begin on this phone. Weeks start on Sunday, as they do in the desktop app. */
function startOfDayAndWeek(): { dayStart: string; weekStart: string } {
  const now = new Date();
  const at = (day: number) => new Date(now.getFullYear(), now.getMonth(), day).toISOString();
  return { dayStart: at(now.getDate()), weekStart: at(now.getDate() - now.getDay()) };
}
