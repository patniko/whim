/**
 * What Copilot reads in a space: when it is due once it is written, and
 * whether it comes back once it is completed.
 *
 * One that couldn't be read, because whim was offline, signed out or closing,
 * waits in `.whim/local` until Copilot can be reached, also after a restart.
 */
import * as fs from 'fs';
import * as path from 'path';
import { net } from 'electron';
import type { Space } from '../../shared/types';
import { parseSpaceWithAI } from '../ai';
import { writeFileAtomic } from '../atomic-file';
import { getConfigValue } from '../config';
import { notifyAllWindows } from '../notify';
import { observeProducer } from '../producer-tasks';
import { getSpace, isInitialized, updateSpaceCAS } from '../storage';
import { scheduleAutoCommit } from '../workspace';
import { withWorkspaceContext } from '../workspace-context';
import { searchForRecall } from './recall';
import { handleRecurrence } from './recurrence';

const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 30 * 60_000;

interface WaitingList {
  /** Null until a workspace has opened. */
  workspace: string | null;
  /** Space ids, each with when its text was written. */
  spaces: Map<string, string>;
}

let waiting: WaitingList = { workspace: null, spaces: new Map() };
let timer: ReturnType<typeof setTimeout> | undefined;
let retryAfterMs = FIRST_RETRY_MS;
let retrying = false;

function listPath(workspace: string): string {
  return path.join(workspace, '.whim', 'local', 'unread-spaces.json');
}

function load(workspace: string): WaitingList['spaces'] {
  try {
    const saved: Record<string, unknown> = JSON.parse(fs.readFileSync(listPath(workspace), 'utf8'));
    return new Map(Object.entries(saved).filter((entry): entry is [string, string] =>
      typeof entry[1] === 'string' && !Number.isNaN(Date.parse(entry[1]))));
  } catch {
    return new Map(); // There is none, or nothing useful in it.
  }
}

function save({ workspace, spaces }: WaitingList): void {
  if (!workspace) return;
  const file = listPath(workspace);
  try {
    if (spaces.size === 0) return fs.rmSync(file, { force: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify(Object.fromEntries(spaces)));
  } catch (error) {
    console.warn('[space-reading] Could not save which spaces are still unread:', error);
  }
}

/** Start with the spaces of this workspace that are still unread from last time. */
export function startReadingSpaces(workspace: string): void {
  waiting = { workspace, spaces: load(workspace) };
  readWaitingSpaces();
}

export function stopReadingSpaces(): void {
  clearTimeout(timer);
}

/** Whether Copilot has yet to read this space, because it couldn't be reached. */
export function isWaitingForCopilot(spaceId: string): boolean {
  return waiting.spaces.has(spaceId);
}

/** Have Copilot read a space that was just written or completed, now or when it can be reached. */
export function readSpace(space: Space): Promise<void> {
  return observeProducer(read(space, new Date().toISOString(), waiting).then(wasRead => {
    // Where one gets through, so do the ones that were waiting.
    if (wasRead) readWaitingSpaces();
    else retryLater();
  }));
}

/** Copilot may be there again. */
export function readWaitingSpaces(): void {
  retryAfterMs = FIRST_RETRY_MS;
  retry();
}

function retry(): void {
  void withWorkspaceContext(() => observeProducer(readAll()));
}

function retryLater(): void {
  clearTimeout(timer);
  // Looking for a network costs nothing, so that doesn't slow down.
  if (waiting.spaces.size > 0) timer = setTimeout(retry, net.isOnline() ? retryAfterMs : FIRST_RETRY_MS);
}

async function readAll(): Promise<void> {
  if (retrying || waiting.spaces.size === 0 || !isInitialized()) return;
  if (!net.isOnline()) return retryLater();
  retrying = true;
  try {
    const list = waiting;
    for (const [id, writtenAt] of list.spaces) {
      const space = await getSpace(id);
      if (space && (space.status === 'done' || !space.due_at)) {
        if (await read(space, writtenAt, list)) continue;
        retryAfterMs = Math.min(retryAfterMs * 2, LONGEST_RETRY_MS);
        break;
      } else {
        // Deleted, or the user has set a date.
        list.spaces.delete(id);
        save(list);
      }
    }
  } finally {
    retrying = false;
    retryLater();
  }
}

/** Resolves with whether Copilot could be reached. If not, the space is on the list afterwards. */
async function read(space: Space, writtenAt: string, list: WaitingList): Promise<boolean> {
  const wasWaiting = list.spaces.has(space.id);
  let title: string | null = null;
  try {
    title = await ask(space, writtenAt);
  } catch (error) {
    console.warn(`[space-reading] ${space.id} has to wait:`, error instanceof Error ? error.message : error);
    // Behind the others, so that one that always fails doesn't hold them up.
    list.spaces.delete(space.id);
    list.spaces.set(space.id, writtenAt);
    save(list);
    if (!wasWaiting) notifyAllWindows('space:processed', { spaceId: space.id });
    return false;
  }
  if (list.spaces.delete(space.id)) save(list);
  notifyAllWindows('space:processed', { spaceId: space.id });
  if (title) await searchForRecall(space.id, title);
  return true;
}

/** Resolves with what an unfinished space is about. */
async function ask(space: Space, writtenAt: string): Promise<string | null> {
  if (space.status === 'done') {
    await handleRecurrence(space);
    return null;
  }
  const { description, client, due_at, due_at_utc } = await parseSpaceWithAI(space.body || space.description, new Date(writtenAt));
  const current = await getSpace(space.id);
  // Finished or deleted by now, or the user has set a date.
  if (!current || current.status === 'done' || current.due_at) return null;
  await updateSpaceCAS(space.id, current.updated_at, { client, due_at, due_at_utc });
  const workspace = getConfigValue('workspace');
  if (workspace) scheduleAutoCommit(workspace);
  return description;
}
