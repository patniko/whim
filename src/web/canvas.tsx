import React, { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { CanvasCommit } from '../shared/ipc-contract';
import type { AgentPage } from '../shared/paging';
import { splitCanvasDocument } from '../shared/canvas-document';
import { followPosition } from '../shared/text-position';
import { versionDate, versionNote } from '../shared/version-label';
import { useBackButton } from './lib/back';
import { pageId, parseDocumentId } from './lib/document-id';
import { explain, explainResult } from './lib/explain';
import { timeAgo } from './lib/format';
import { OpenDocument } from './lib/open-document';
import { useList } from './lib/use-list';
import { RichText } from './rich-text';
import { Empty, LoadError, ScreenHeader, useWhim, useWhimEvents } from './whim';
import { workerId, WorkerForm, Workers } from './workers';

const AUTOSAVE_MS = 1500;

/** A canvas opened for reading and writing. `problem` says why it couldn't be opened, stored or refreshed. */
function useDocument(documentId: string) {
  const { client, resyncs } = useWhim();
  const [doc, setDoc] = useState<OpenDocument | null>(null);
  const [problem, setProblem] = useState('');
  const [saving, setSaving] = useState(false);
  const [openings, openAgain] = useReducer((count: number) => count + 1, 0);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const autosave = useRef<number>(undefined);
  /** Newest update, for when it arrives before the canvas is open. */
  const lastUpdate = useRef<{ content: string; seq: number } | null>(null);

  useEffect(() => {
    let left = false;
    setProblem('');
    OpenDocument.open(client, documentId, redraw).then((opened) => {
      if (left) return opened.release();
      if (lastUpdate.current) void opened.receive(lastUpdate.current.content, lastUpdate.current.seq);
      setDoc(opened);
    }, (error) => {
      if (!left) setProblem(explain(error, 'Could not open this canvas.'));
    });
    return () => { left = true; };
  }, [client, documentId, openings]);

  useWhimEvents(({ channel, payload, seq }) => {
    if (channel !== 'canvas:content-updated') return;
    const update = payload as { spaceId: string; content: string };
    if (update.spaceId !== documentId) return;
    lastUpdate.current = { content: update.content, seq };
    void doc?.receive(update.content, seq);
  });

  /** Resolves to whether everything typed is stored. */
  const save = useCallback(async (): Promise<boolean> => {
    window.clearTimeout(autosave.current);
    if (!doc?.unsaved) return true;
    setSaving(true);
    try {
      await doc.save();
      setProblem('');
      return true;
    } catch (error) {
      setProblem(explain(error, 'Your changes are not saved yet.'));
      return false;
    } finally {
      setSaving(false);
    }
  }, [doc]);

  const retry = useCallback(async () => {
    if (!doc) openAgain();
    // Saving brings in what others changed, too.
    else if (doc.unsaved) await save();
    else {
      try {
        await doc.refresh();
        setProblem('');
      } catch (error) {
        setProblem(explain(error, 'Could not refresh this canvas.'));
      }
    }
  }, [doc, save]);

  const catchUp = useRef(() => { /* set below */ });
  catchUp.current = () => { if (doc || problem) void retry(); };
  useEffect(() => catchUp.current(), [resyncs]);

  // A phone may stop the page at any time once it is in the background.
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') void save(); };
    const onUnload = (event: Event) => { if (doc?.unsaved) event.preventDefault(); };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('beforeunload', onUnload);
      window.clearTimeout(autosave.current);
    };
  }, [doc, save]);

  const edit = (body: string) => {
    doc!.edit(body);
    window.clearTimeout(autosave.current);
    autosave.current = window.setTimeout(() => void save(), AUTOSAVE_MS);
  };
  return { doc, problem, saving, edit, save, retry };
}

type Panel = 'workers' | 'pages' | 'versions';

const showModal = (dialog: HTMLDialogElement | null) => dialog?.showModal();

/** A space's canvas, one of its pages, or another Markdown file in the workspace. */
export function CanvasScreen({ documentId, title, onClose }: { documentId: string; title?: string; onClose: () => void }) {
  const { client, prompts, resyncs, attempt, notify } = useWhim();
  const { doc, problem, saving, edit, save, retry } = useDocument(documentId);
  const { spaceId, page } = parseDocumentId(documentId);
  const [spaceTitle, setSpaceTitle] = useState('');
  const [editing, setEditing] = useState(false);
  const [locked, setLocked] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [version, setVersion] = useState<CanvasCommit | null>(null);
  const [leaving, setLeaving] = useState(false);
  const leaveCount = useRef(0);
  const textBox = useRef<HTMLTextAreaElement>(null);
  const stay = useBackButton(() => void leave());

  // A change from elsewhere replaces the text, which puts the caret at the end of it.
  const box = textBox.current;
  const typing = box && doc && box === document.activeElement && box.value !== doc.body
    ? { before: box.value, start: box.selectionStart, end: box.selectionEnd, scrollTop: box.scrollTop } : null;
  useLayoutEffect(() => {
    if (!typing || !box) return;
    const { before, start, end, scrollTop } = typing;
    box.setSelectionRange(followPosition(before, box.value, start), followPosition(before, box.value, end));
    box.scrollTop = scrollTop;
  });

  useEffect(() => {
    if (!spaceId) return;
    client.invoke('space:get', spaceId).then((space) => setSpaceTitle(space?.description ?? ''))
      .catch((error) => console.warn('[web] Title could not be loaded:', error));
  }, [client, spaceId, resyncs]);
  useWhimEvents(({ channel, payload }) => {
    if (!channel.startsWith('space:') || (payload as { spaceId?: string }).spaceId !== spaceId) return;
    if (channel === 'space:title-updated') setSpaceTitle((payload as { title: string }).title);
    if (channel === 'space:deleted' && !doc?.unsaved) {
      notify('This space was deleted.');
      onClose();
    }
  });

  function drop() {
    doc?.release();
    onClose();
  }

  async function leave() {
    if (!doc?.unsaved) return drop();
    stay();
    setLeaving(true);
    const count = ++leaveCount.current;
    if (await save() && count === leaveCount.current) drop();
  }

  function keepEditing() {
    leaveCount.current++;
    setLeaving(false);
  }

  async function startWorker(task: string, agent: string) {
    // The worker reads the stored canvas.
    if (!(await save())) return { error: 'Your changes have to be saved before a worker can start.' };
    const { selectionStart = 0, selectionEnd = 0, value = '' } = textBox.current ?? {};
    const quote = value.slice(selectionStart, selectionEnd);
    return client.invoke('agent:launch-from-comment', documentId, task, quote, { quote, prefix: '', suffix: '' }, agent || 'agent', null);
  }

  async function restore() {
    if (!confirm('Restore this version? The current text stays in the version history.')) return;
    // Text typed from here on would be merged into the restored version.
    setLocked(true);
    // whim keeps the current text as a version of its own, so it needs all of it.
    if (!(await save())) notify('Your changes have to be saved before you can restore a version.');
    else if (await attempt('Could not restore this version.', () => client.invoke('canvas:restore', documentId, version!.sha))) {
      await retry();
      setVersion(null);
    }
    setLocked(false);
  }

  const waiting = prompts.filter((prompt) => prompt.spaceId && parseDocumentId(prompt.spaceId).spaceId === spaceId).length;
  const tab = (name: Panel, label: string, count = 0) => (
    <button className={panel === name ? 'active' : ''} aria-expanded={panel === name} onClick={() => setPanel(panel === name ? null : name)}>
      {label} {count > 0 && <span className="badge">{count}</span>}
    </button>
  );

  return (
    <div className="screen">
      <ScreenHeader title={page ?? (spaceTitle || title || 'Canvas')} subtitle={page && spaceTitle} onBack={() => void leave()}>
        {editing && doc && <span className="hint">{saving ? 'Saving…' : doc.unsaved ? '' : 'Saved'}</span>}
        {doc && <button onClick={() => { if (editing) void save(); setEditing(!editing); }}>{editing ? 'Done' : 'Edit'}</button>}
      </ScreenHeader>
      {problem && doc && !leaving && (
        <p className="error row" role="alert"><span>{problem}</span> <button onClick={() => void retry()}>Try again</button></p>
      )}

      <div className="scroll canvas">
        {!doc ? (problem ? <LoadError message={problem} retry={() => void retry()} /> : <p className="empty">Loading…</p>)
          : editing ? (
            <textarea ref={textBox} value={doc.body} onChange={(event) => edit(event.target.value)} readOnly={locked} data-autosave
              onFocus={() => setPanel(null)} aria-label="Canvas text" placeholder="Write something…" autoFocus={!doc.body} />
          ) : doc.body.trim() ? <RichText text={doc.body} documentId={documentId} />
            : <Empty title="This canvas is empty" detail="Choose Edit to write something." />}
      </div>

      {spaceId && (
        <div className="dock">
          <nav className="tabs" aria-label="About this canvas">
            {tab('workers', 'Workers', waiting)}
            {tab('pages', 'Pages')}
            {tab('versions', 'Version history')}
          </nav>
          {panel && (
            <div className="scroll">
              {panel === 'workers' && <CanvasWorkers spaceId={spaceId} documentId={documentId} start={startWorker} />}
              {panel === 'pages' && <CanvasPages spaceId={spaceId} page={page} />}
              {panel === 'versions' && <CanvasVersions documentId={documentId} onOpen={setVersion} />}
            </div>
          )}
        </div>
      )}

      {version && <VersionScreen documentId={documentId} version={version} busy={locked} onClose={() => setVersion(null)} onRestore={restore} />}
      {leaving && (
        <dialog className="card stack" ref={showModal} onCancel={keepEditing}>
          <p>{saving || !problem ? 'Saving your changes…' : problem}</p>
          <button className="primary" disabled={saving} onClick={() => void leave()}>Try again</button>
          <button onClick={keepEditing}>Keep editing</button>
          <button className="danger" onClick={drop}>Discard and leave</button>
        </dialog>
      )}
    </div>
  );
}

function CanvasWorkers({ spaceId, documentId, start }: {
  spaceId: string;
  documentId: string;
  start: React.ComponentProps<typeof WorkerForm>['start'];
}) {
  const { client, prompts, resyncs } = useWhim();
  const list = useList<AgentPage['items'][number], AgentPage>(
    useCallback((cursor) => client.invoke('agent:list-page', { spaceId, includePages: true, cursor }), [client, spaceId]),
    workerId, resyncs,
  );
  useWhimEvents(({ channel }) => { if (channel.startsWith('agent:')) list.refresh(); });
  const waiting = prompts.filter(({ agentId }) => list.page?.items.some((worker) => worker.agentId === agentId));
  return (
    <Workers list={list} prompts={waiting}>
      <WorkerForm draft={`worker-on:${documentId}`} placeholder="What should be done on this canvas?"
        hint="To point at a part of the text, choose Edit and select it first."
        start={async (task, agent) => {
          const result = await start(task, agent);
          list.refresh();
          return result;
        }} />
    </Workers>
  );
}

function CanvasPages({ spaceId, page: current }: { spaceId: string; page?: string }) {
  const { client, resyncs, openCanvas } = useWhim();
  const [pages, setPages] = useState<string[]>();
  const [failed, setFailed] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const result = await client.invoke('canvas:list-pages', spaceId);
      if (result.error) throw new Error(result.error);
      setPages(result.pages.map((file) => file.replace(/\.md$/, '')));
    } catch (failure) {
      console.warn('[web] Pages could not be loaded:', failure);
      setFailed(true);
    }
  }, [client, spaceId]);
  useEffect(() => { void load(); }, [load, resyncs]);

  async function create(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await client.invoke('canvas:create-page', spaceId, name.trim());
      if (result.error) setError(explainResult(result.error, 'Could not add this page.'));
      else {
        setName('');
        void load();
        openCanvas(pageId(spaceId, result.page));
      }
    } catch (failure) {
      setError(explain(failure, 'Could not add this page.'));
    }
    setBusy(false);
  }

  return (
    <div className="stack">
      {failed && <LoadError message="Could not load the pages." retry={() => void load()} />}
      {current && <button onClick={() => openCanvas(spaceId)}>Main canvas</button>}
      {pages?.filter((page) => page !== current).map((page) => (
        <button key={page} onClick={() => openCanvas(pageId(spaceId, page))}>{page}</button>
      ))}
      <form className="row" onSubmit={create}>
        <input value={name} onChange={(event) => setName(event.target.value)} aria-label="Name of a new page" placeholder="New page" />
        <button className="primary" disabled={busy || !name.trim()}>Add</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

function CanvasVersions({ documentId, onOpen }: { documentId: string; onOpen: (version: CanvasCommit) => void }) {
  const { client, resyncs } = useWhim();
  const [versions, setVersions] = useState<CanvasCommit[]>();
  const [unavailable, setUnavailable] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const result = await client.invoke('canvas:history', documentId);
      if (result.error) throw new Error(result.error);
      setVersions(result.commits);
      setUnavailable(!!result.unavailable);
    } catch (error) {
      console.warn('[web] Version history could not be loaded:', error);
      setFailed(true);
    }
  }, [client, documentId]);
  useEffect(() => { void load(); }, [load, resyncs]);
  useWhimEvents(({ channel }) => { if (channel === 'workspace:committed') void load(); });

  if (failed) return <LoadError message="Could not load the version history." retry={() => void load()} />;
  if (!versions) return <p className="empty">Loading…</p>;
  if (versions.length === 0) {
    return unavailable ? <Empty title="No version history" detail="You can turn it on in the whim app: open a canvas there and choose Version history from its menu." />
      : <Empty title="No versions yet" detail="whim keeps one each time you finish editing." />;
  }
  return (
    <div className="stack">
      {versions.map((version) => (
        <button key={version.sha} className="card plain" onClick={() => onOpen(version)}>
          <span className="title">{versionDate(version)}</span>
          <span className="meta"><span>{timeAgo(version.date)}</span> {versionNote(version) && <span>{versionNote(version)}</span>}</span>
        </button>
      ))}
    </div>
  );
}

/** An earlier version, for reading only. */
function VersionScreen({ documentId, version, busy, onClose, onRestore }: {
  documentId: string;
  version: CanvasCommit;
  busy: boolean;
  onClose: () => void;
  onRestore: () => Promise<void>;
}) {
  const { client } = useWhim();
  const [content, setContent] = useState<string>();
  const [problem, setProblem] = useState('');
  useBackButton(onClose);

  const load = useCallback(async () => {
    setProblem('');
    try {
      const result = await client.invoke('canvas:preview-version', documentId, version.sha);
      if (result.error) setProblem(explainResult(result.error, 'Could not load this version.'));
      else setContent(splitCanvasDocument(result.content).body);
    } catch (error) {
      setProblem(explain(error, 'Could not load this version.'));
    }
  }, [client, documentId, version]);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="screen">
      <ScreenHeader title={versionDate(version)} subtitle={versionNote(version) || timeAgo(version.date)} onBack={onClose}>
        {content !== undefined && <button className="primary" disabled={busy} onClick={() => void onRestore()}>Restore</button>}
      </ScreenHeader>
      <div className="scroll canvas">
        {problem ? <LoadError message={problem} retry={() => void load()} />
          : content === undefined ? <p className="empty">Loading…</p>
            : content.trim() ? <RichText text={content} documentId={documentId} /> : <Empty title="This version is empty" />}
      </div>
    </div>
  );
}
