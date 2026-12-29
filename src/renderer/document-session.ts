import type { CanvasTarget } from '../shared/types';

/**
 * Which document this window has open.
 *
 * Opening, closing and swapping versions all replace the one editor, and each
 * waits on files. Two of them overlapping used to save an editor that had not
 * loaded yet over the document it was loading. Here they run one at a time, and
 * the newest request wins: an older open that is still loading is dropped
 * before it shows anything.
 */

export interface WindowDocument {
  id: string;
  target: CanvasTarget;
}

/** The id main and the editor know a document by. */
export function documentId(target: CanvasTarget): string {
  switch (target.kind) {
    case 'space': return target.id;
    case 'skill': return `__skill__${target.id}`;
    case 'page': return `__page__${target.spaceId}/${encodeURIComponent(target.page)}`;
    case 'file': return `__file__${encodeURIComponent(target.filePath)}`;
  }
}

/** The document an id stands for, or null when it isn't one, as for a worker with no space. */
export function documentTarget(id: string, title = ''): CanvasTarget | null {
  const [, kind, rest] = /^__(page|file|skill|workspace)__(.*)$/s.exec(id) ?? [];
  try {
    switch (kind) {
      case undefined: return id ? { kind: 'space', id, title } : null;
      case 'skill': return { kind, id: rest, title };
      case 'file': return { kind, filePath: decodeURIComponent(rest), title };
      case 'page': {
        const slash = rest.indexOf('/');
        return slash < 1 ? null : {
          kind, spaceId: rest.slice(0, slash), page: decodeURIComponent(rest.slice(slash + 1)), title,
        };
      }
      default: return null;
    }
  } catch {
    return null;
  }
}

/** The space whose folder a document lives in. */
export function owningSpaceId(target: CanvasTarget | null): string | null {
  return target?.kind === 'space' ? target.id : target?.kind === 'page' ? target.spaceId : null;
}

/** A page is linked from its space by file name, as in `[Venues](venues.md)`. Turn that into a `whim://` link. */
export function whimLink(id: string, url: string): string {
  const spaceId = owningSpaceId(documentTarget(id));
  const [, page] = /^(?:\.\/)?([a-z0-9][a-z0-9-]*)\.md(?:#.*)?$/.exec(url) ?? [];
  if (!spaceId || !page) return url;
  return page === 'canvas' ? `whim://space/${spaceId}` : `whim://page/${spaceId}/${page}`;
}

export interface DocumentHost {
  /** Load the file and start following it. Failures come back as `error`. */
  read(document: WindowDocument): Promise<{ content: string; error?: string }>;
  /** Stop following the file. Writes nothing. */
  release(id: string): Promise<unknown>;
  loading(document: WindowDocument): void;
  show(document: WindowDocument, content: string): void;
  unavailable(document: WindowDocument, error: string): void;
  /** Remove the editor, saving first if asked. False keeps the document open. */
  leave(document: WindowDocument, save: boolean): Promise<boolean>;
  left(document: WindowDocument): void | Promise<void>;
}

export interface DocumentSession {
  current(): WindowDocument | null;
  /** True once the document is on screen. */
  open(target: CanvasTarget): Promise<boolean>;
  /** False when the document stayed open because it couldn't be saved. */
  close(): Promise<boolean>;
  /** Close without saving, for a document that no longer exists. */
  discard(): Promise<void>;
  /** Do something with the open document while nothing opens or closes. */
  change(task: (document: WindowDocument) => Promise<void>): Promise<void>;
}

export function createDocumentSession(host: DocumentHost): DocumentSession {
  let current: WindowDocument | null = null;
  let opening: { id: string; done: Promise<boolean> } | null = null;
  let latest = 0;
  let overtake = (): void => {};
  let queue: Promise<unknown> = Promise.resolve();

  function inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  function begin(): number {
    opening = null;
    overtake();
    return ++latest;
  }

  const release = (id: string): Promise<unknown> => host.release(id)
    .catch(error => console.error('[canvas] could not release a document', error));

  async function leaveCurrent(save: boolean): Promise<boolean> {
    const document = current;
    if (!document) return true;
    if (!await host.leave(document, save)) return false;
    current = null;
    await release(document.id);
    await host.left(document);
    return true;
  }

  async function open(target: CanvasTarget, id: string, turn: number): Promise<boolean> {
    if (turn !== latest) return false;
    if (current?.id === id) return true;
    if (!await leaveCurrent(true) || turn !== latest) return false;

    const document = { id, target };
    host.loading(document);
    const reading = host.read(document).catch((error): { content: string; error?: string } => {
      console.error('[canvas] could not load a document', error);
      return { content: '', error: 'open_failed' };
    });
    const result = await Promise.race([
      reading,
      new Promise<null>(resolve => { overtake = () => resolve(null); }),
    ]);
    if (!result || turn !== latest) {
      // Main may be following the file by now. Let it go, unless it has been
      // asked for again in the meantime.
      void reading.then(({ error }) => {
        if (!error && current?.id !== id && opening?.id !== id) return release(id);
      });
      return false;
    }
    if (result.error) {
      host.unavailable(document, result.error);
      return false;
    }

    current = document;
    try {
      host.show(document, result.content);
    } catch (error) {
      console.error('[canvas] could not show a document', error);
      current = null;
      await release(id);
      host.unavailable(document, 'open_failed');
      return false;
    }
    return true;
  }

  return {
    current: () => current,

    open(target) {
      const id = documentId(target);
      // A double click asks for the same document twice.
      if (opening?.id === id) return opening.done;
      const turn = begin();
      const done = inTurn(() => open(target, id, turn)).finally(() => {
        if (opening?.done === done) opening = null;
      });
      opening = { id, done };
      return done;
    },

    close() {
      begin();
      return inTurn(() => leaveCurrent(true));
    },

    async discard() {
      begin();
      await inTurn(() => leaveCurrent(false));
    },

    change(task) {
      const turn = latest;
      return inTurn(async () => {
        if (current && turn === latest) await task(current);
      });
    },
  };
}
