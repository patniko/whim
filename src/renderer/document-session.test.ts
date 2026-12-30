import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasTarget } from '../shared/types';
import { createDocumentSession, documentId, documentTarget, whimLink, type DocumentHost, type DocumentSession } from './document-session';

const space = (id: string): CanvasTarget => ({ kind: 'space', id, title: id });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

/** Every effect the session has on the window and on main, in order. */
let log: string[];
let reads: Map<string, Array<(result: { content: string; error?: string }) => void>>;
let canSave: boolean;
let session: DocumentSession;

beforeEach(() => {
  log = [];
  reads = new Map();
  canSave = true;
  const host: DocumentHost = {
    read: ({ id }) => new Promise((resolve, reject) => {
      if (id === 'unreadable') reject(new Error('The editor did not load'));
      log.push(`read ${id}`);
      reads.set(id, [...(reads.get(id) ?? []), resolve]);
    }),
    release: async id => { log.push(`release ${id}`); },
    loading: () => {},
    show: ({ id }, content) => { log.push(`show ${id}: ${content}`); },
    unavailable: ({ id }, error) => { log.push(`unavailable ${id}: ${error}`); },
    leave: async ({ id }, save) => {
      if (save && !canSave) return false;
      log.push(`${save ? 'save' : 'drop'} ${id}`);
      return true;
    },
    left: () => {},
  };
  session = createDocumentSession(host);
});

function arrive(id: string, result: { content: string; error?: string } = { content: `text of ${id}` }): Promise<unknown> {
  reads.get(id)!.shift()!(result);
  return settle();
}

async function open(id: string): Promise<void> {
  const opened = session.open(space(id));
  await settle();
  await arrive(id);
  await opened;
  log = [];
}

describe('document session', () => {
  it('saves and lets go of one document before loading the next', async () => {
    await open('a');
    const opened = session.open(space('b'));
    await settle();
    await arrive('b');
    expect(await opened).toBe(true);
    expect(log).toEqual(['save a', 'release a', 'read b', 'show b: text of b']);
  });

  it('closes at once while a document loads, showing and saving nothing', async () => {
    const opened = session.open(space('a'));
    await settle();
    expect(await session.close()).toBe(true);
    expect(await opened).toBe(false);
    expect(log).toEqual(['read a']);

    await arrive('a');
    expect(log).toEqual(['read a', 'release a']);
    expect(session.current()).toBeNull();
  });

  it('drops a document that is still loading when another is opened', async () => {
    const first = session.open(space('a'));
    await settle();
    const second = session.open(space('b'));
    await settle();
    await arrive('b');
    await arrive('a');
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(log).toEqual(['read a', 'read b', 'show b: text of b', 'release a']);
  });

  it('opens a document once when it is asked for twice', async () => {
    const asked = [session.open(space('a')), session.open(space('a'))];
    await settle();
    await arrive('a');
    expect(await Promise.all(asked)).toEqual([true, true]);
    expect(await session.open(space('a'))).toBe(true);
    expect(log).toEqual(['read a', 'show a: text of a']);
  });

  it('keeps following a document that was closed and reopened while loading', async () => {
    void session.open(space('a'));
    await settle();
    await session.close();
    const reopened = session.open(space('a'));
    await settle();
    await arrive('a');
    await arrive('a');
    expect(await reopened).toBe(true);
    expect(log).not.toContain('release a');
  });

  it('stays on a document that could not be saved', async () => {
    await open('a');
    canSave = false;
    expect(await session.open(space('b'))).toBe(false);
    expect(await session.close()).toBe(false);
    expect(session.current()?.id).toBe('a');
    expect(log).toEqual([]);
  });

  it('can always be closed after a document failed to open', async () => {
    const opened = session.open(space('gone'));
    await settle();
    await arrive('gone', { content: '', error: 'not_found' });
    expect(await opened).toBe(false);
    canSave = false;
    expect(await session.close()).toBe(true);
    expect(log).toEqual(['read gone', 'unavailable gone: not_found']);
  });

  it('says so when loading breaks off, and opens the next document', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await session.open(space('unreadable'))).toBe(false);
    await open('a');
    expect(session.current()?.id).toBe('a');
  });

  it('drops a deleted document without saving it', async () => {
    await open('a');
    await session.discard();
    expect(log).toEqual(['drop a', 'release a']);
  });

  it('finishes a change before closing, and skips one meant for a document that has gone', async () => {
    await open('a');
    let finish!: () => void;
    const change = session.change(async ({ id }) => {
      log.push(`changing ${id}`);
      await new Promise<void>(resolve => { finish = resolve; });
      log.push(`changed ${id}`);
    });
    await settle();
    const closed = session.close();
    const late = session.change(async ({ id }) => { log.push(`too late for ${id}`); });
    finish();
    await Promise.all([change, closed, late]);
    expect(log).toEqual(['changing a', 'changed a', 'save a', 'release a']);
  });
});

describe('document ids', () => {
  it.each([
    [space('s1'), 's1'],
    [{ kind: 'skill', id: 'standup', title: '' }, '__skill__standup'],
    [{ kind: 'page', spaceId: 's1', page: 'Q3 plan/é', title: '' }, '__page__s1/Q3%20plan%2F%C3%A9'],
    [{ kind: 'file', filePath: 'C:\\notes\\a b.md', title: '' }, '__file__C%3A%5Cnotes%5Ca%20b.md'],
  ] as Array<[CanvasTarget, string]>)('names %o the way main does, and reads it back', (target, id) => {
    expect(documentId(target)).toBe(id);
    expect(documentTarget(id, target.title)).toEqual(target);
  });

  it.each(['__workspace__', '__page__/nameless', '__page__s1/%E0%A4%A', ''])('knows %j is not a document', id => {
    expect(documentTarget(id)).toBeNull();
  });

  it.each([
    ['s1', 'venues.md', 'whim://page/s1/venues'],
    ['s1', './venue-ideas.md#budget', 'whim://page/s1/venue-ideas'],
    ['__page__s1/venues', 'canvas.md', 'whim://space/s1'],
    ['s1', 'https://example.com/venues.md', 'https://example.com/venues.md'],
    ['s1', '../s2/canvas.md', '../s2/canvas.md'],
    ['__file__%2Fwork%2Fa.md', 'venues.md', 'venues.md'],
    ['__skill__standup', 'venues.md', 'venues.md'],
  ])('in %s, a link to %s leads to %s', (id, url, leadsTo) => {
    expect(whimLink(id, url)).toBe(leadsTo);
  });
});
