import { Worker } from 'worker_threads';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { AsyncLocalStorage } from 'async_hooks';
import { notifyAllWindows } from './notify';
import type * as Database from './database';
import type { StorageCommands, StorageMethod, StorageReply, StorageRequest, StorageNotification } from './storage-contract';
import { recordTiming, startTiming } from '../shared/performance';
import { workspaceContext, workspaceGeneration as generation, advanceWorkspaceGeneration, withWorkspaceContext, withStorageGeneration } from './workspace-context';
export { withWorkspaceContext, withStorageGeneration, assertWorkspaceContext } from './workspace-context';

type AsyncCommands = {
  [K in StorageMethod]: (...args: Parameters<StorageCommands[K]>) => Promise<Awaited<ReturnType<StorageCommands[K]>>>;
};

const MAX_PENDING = 256;
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
let worker: Worker | undefined;
let sequence = 0;
let initialized = false;
let workspace: string | null = null;
let closing = false;
let closePromise: Promise<void> | undefined;
let pendingBytes = 0;
const interrupt = new Int32Array(new SharedArrayBuffer(4));
let failure: Error | undefined;
const barrierContext = new AsyncLocalStorage<boolean>();
let barrier: Promise<void> | undefined;
let deferredBytes = 0;
const deferred = new Set<() => void>();

/**
 * Hold storage still while `run` lets Git read or change the event log, then
 * take in what changed. Everything else waits, so never do network IO in here,
 * nor await anything that could itself be waiting for storage.
 *
 * Git also gets its turn when the cache can't be updated. The log is what has
 * to be saved, and the cache is rebuilt from it at the latest on the next start.
 */
export async function withStorageBarrier<T>(run: () => Promise<T>): Promise<T> {
  if (barrier) throw new Error('Workspace mutation already in progress');
  let release!: () => void;
  barrier = new Promise<void>(resolve => { release = resolve; });
  const takeInChanges = () => applyIncomingChanges()
    .catch(error => console.error('[storage] Could not take in changes to the event log:', error));
  try {
    return await barrierContext.run(true, async () => {
      await takeInChanges();
      try { return await run(); }
      finally { await takeInChanges(); }
    });
  } finally {
    barrier = undefined;
    release();
    for (const resume of deferred) resume();
  }
}

/** Bring the cache up to date after something other than whim changed the event log. */
export async function applyIncomingChanges(): Promise<void> {
  reportLogProblems(await request('applyIncomingChanges', []));
}

let toldAboutNewerVersion = false;

/** Tell the user once. Damage has been repaired by now, so the next start finds nothing to report. */
function reportLogProblems(problems: Database.LogProblems | null): void {
  if (!problems) return;
  const { damagedCopies, missingFiles } = problems;
  const newerVersion = problems.newerVersion && !toldAboutNewerVersion;
  if (!damagedCopies.length && !missingFiles.length && !newerVersion) return;
  toldAboutNewerVersion ||= newerVersion;
  void import('electron').then(({ dialog }) => dialog.showMessageBox({
    type: 'warning',
    message: damagedCopies.length ? "whim couldn't read part of this workspace's history"
      : missingFiles.length ? "Part of this workspace's history is missing"
        : 'This workspace was used with a newer version of whim',
    detail: [
      ...(damagedCopies.length ? [`The damaged entries were skipped and everything else is here. The original ${damagedCopies.length === 1 ? 'file is' : 'files are'} still at:\n${damagedCopies.join('\n')}`] : []),
      ...(missingFiles.length ? [`Everything else is here. If another app is still syncing this folder, restart whim when it has finished. Missing:\n${missingFiles.join('\n')}`] : []),
      ...(newerVersion ? ['Some entries can only be read by a newer version. They were kept. Update whim on this computer to see them.'] : []),
    ].join('\n\n'),
  })).catch(error => console.error('[storage] Could not show the history warning:', error));
}

const pending = new Map<number, {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  bytes: number;
  started: number;
  method: StorageMethod;
}>();

export type StorageReadiness = import('../shared/ipc-contract').StorageStatus;
let indexing = false;
export function getStorageReadiness(): StorageReadiness {
  return {
    state: failure ? 'failed' : closing ? 'closing' : initialized ? 'ready' : worker ? 'opening' : 'closed',
    generation, pending: pending.size + deferred.size, indexing,
  };
}
export function isInitialized(): boolean { return initialized; }
/** The folder of the workspace that is open, or null while none is. */
export function getOpenWorkspace(): string | null { return initialized ? workspace : null; }
export function getStorageGeneration(): number { return generation; }

function fail(error: Error): void {
  failure = error;
  initialized = false;
  for (const entry of pending.values()) entry.reject(error);
  pending.clear();
  pendingBytes = 0;
}

function ensureWorker(): Worker {
  if (failure) throw failure;
  if (worker) return worker;
  const instance = new Worker(path.join(__dirname, 'storage-worker.js'), { workerData: { interrupt: interrupt.buffer } });
  worker = instance;
  instance.on('message', (reply: StorageReply | StorageNotification) => {
    if ('notification' in reply) {
      if (worker === instance) withWorkspaceContext(() => notifyAllWindows(reply.channel, ...reply.args));
      return;
    }
    const entry = pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id);
    pendingBytes -= entry.bytes;
    const elapsed = performance.now() - entry.started;
    recordTiming('storage.roundtrip', elapsed, reply.ok);
    recordTiming('storage.execution', reply.durationMs, reply.ok);
    if (process.env.WHIM_PERF === '1' && elapsed >= 50) console.info('[perf:storage]', {
      method: entry.method, durationMs: elapsed, executionMs: reply.durationMs, queued: pending.size,
    });
    if (reply.ok) entry.resolve(reply.value);
    else entry.reject(new Error(reply.error));
  });
  instance.on('error', error => { if (worker === instance) fail(error); });
  instance.on('exit', code => {
    if (worker === instance) {
      worker = undefined;
      if (!closing || pending.size) fail(new Error(`Storage worker exited (${code})`));
    }
  });
  return instance;
}

function request<K extends StorageMethod>(
  method: K, args: Parameters<StorageCommands[K]>, allowClosing = false,
): Promise<Awaited<ReturnType<StorageCommands[K]>>> {
  if (closing && !allowClosing) return Promise.reject(new Error('Storage is closing'));
  if (method !== 'compactOldSegments') Atomics.store(interrupt, 0, 1);
  const requestGeneration = workspaceContext.getStore() ?? generation;
  if (requestGeneration !== generation) return Promise.reject(new Error('Stale workspace operation'));
  // Bound admission before structured-cloning large documents into the worker.
  // Binary data counts as its own size, not as the much longer JSON for it.
  let bytes = 0;
  bytes += Buffer.byteLength(JSON.stringify(args.map((arg: unknown) => {
    if (!ArrayBuffer.isView(arg)) return arg;
    bytes += arg.byteLength;
    return null;
  })));
  // A full queue waits for the barrier, so the barrier can't wait for room in it.
  const isBarrierWork = barrierContext.getStore() === true;
  if (!allowClosing && !isBarrierWork &&
      (pending.size + deferred.size >= MAX_PENDING || pendingBytes + deferredBytes + bytes > MAX_PENDING_BYTES)) {
    return Promise.reject(new Error('Storage busy: queue capacity exceeded; retry the operation'));
  }
  if (barrier && !isBarrierWork) {
    deferredBytes += bytes;
    return new Promise((resolve, reject) => {
      const resume = () => {
        deferred.delete(resume);
        deferredBytes -= bytes;
        try {
          withStorageGeneration(requestGeneration, () => request(method, args, allowClosing)).then(resolve, reject);
        } catch (error) { reject(error); }
      };
      deferred.add(resume);
    });
  }
  return new Promise((resolve, reject) => {
    const instance = ensureWorker();
    const id = ++sequence;
    pendingBytes += bytes;
    pending.set(id, {
      resolve: value => resolve(value as Awaited<ReturnType<StorageCommands[K]>>),
      reject, bytes, started: performance.now(), method,
    });
    try {
      instance.postMessage({ id, method, args, generation: requestGeneration } satisfies StorageRequest);
    } catch (error) {
      pending.delete(id);
      pendingBytes -= bytes;
      reject(error);
    }
  });
}

const commands = new Proxy({} as AsyncCommands, {
  get: (_target, method: StorageMethod) => (...args: Parameters<StorageCommands[StorageMethod]>) => request(method, args),
});

export async function initDatabase(...args: Parameters<typeof Database.initDatabase>): Promise<void> {
  const end = startTiming('startup.storage');
  if (closing) throw new Error('Storage is closing');
  initialized = false;
  advanceWorkspaceGeneration();
  const current = generation;
  let problems: Database.LogProblems | null;
  try { problems = await workspaceContext.run(generation, () => request('initDatabase', args)); }
  catch (error) { end(false); throw error; }
  if (current !== generation) throw new Error('Workspace changed during initialization');
  // The cache is at <workspace>/.whim/spaces.db.
  workspace = path.dirname(path.dirname(args[0]));
  initialized = true;
  end();
  reportLogProblems(problems);
}

/** Admission closes synchronously; the final message follows every admitted operation. */
export function closeDatabase(): Promise<void> {
  if (!closePromise) {
    closePromise = closeWorker().finally(() => { closePromise = undefined; });
  }
  return closePromise;
}

async function closeWorker(): Promise<void> {
  if (barrier && !barrierContext.getStore()) await barrier;
  const instance = worker;
  closing = true;
  initialized = false;
  try {
    if (failure) throw failure;
    if (instance) await request('closeDatabase', [], true);
  } finally {
    try {
      if (instance) await instance.terminate();
    } finally {
      // Keep the instance registered until exit so unexpected exits settle
      // admitted requests. A failed worker can be reopened after this close.
      if (worker === instance) worker = undefined;
      if (pending.size) fail(new Error('Storage closed before pending operations completed'));
      failure = undefined;
      if (instance) advanceWorkspaceGeneration();
      closing = false;
    }
  }
}

export async function syncCanvasContent(workspace: string): Promise<void> {
  indexing = true;
  const current = generation;
  try {
    await request('settleSpaceFolders', [workspace]);
    let cursor: string | undefined;
    do {
      if (generation !== current) throw new Error('Workspace changed during canvas indexing');
      cursor = (await request('syncCanvasBatch', [workspace, cursor])).cursor;
    } while (cursor);
  }
  finally { indexing = false; }
}

export async function indexSkills(workspace: string): Promise<void> {
  const current = workspaceContext.getStore() ?? generation;
  let cursor: string | undefined;
  do {
    const batch = await withStorageGeneration(current, () => request('indexSkillsBatch', [workspace, cursor]));
    if (current !== generation) throw new Error('Stale workspace operation');
    cursor = batch.cursor;
  } while (cursor);
}

export const {
  openRuntimeHistory, appendRuntimeHistory, queryRuntimeHistory, removeRuntimeHistory,
  createSpace, getSpace, listSpaces, updateSpace, updateSpaceCAS,
  listSpaceSummaries,
  listAgentSummaries,
  listAgentHistoryPage,
  listActivityPage,
  getSpaceSummary,
  assignSpaceFolder, logSpaceEvent, deleteSpace,
  updateCanvasContent, getLatestSpaceForSkill, hasActiveAgentForSpace,
  createCanvasAgent, updateCanvasAgentStatus, listAllRunningAgents,
  createAgentSession, updateAgentSessionStatus, updateAgentSessionCcaResult,
  updateAgentSessionYolo, getAgentSession, listAgentSessions, updateAgentSessionId,
  deleteAgentSession, appendAgentChatEvent, listAgentChatEvents,
  upsertSkill, removeSkill, listSkills, getSkill, createSubagentRecord,
  updateSubagentRecord, listSubagentRecords, createSubagentToolCall,
  updateSubagentToolCall, listSubagentToolCalls, getActivityStats,
  initWorkspace,
  writeDocument, readDocument, prepareSpaceFolder,
  createSkillDocument, deleteSkillDirectory, readSkillDocument, describeSkills,
  readCanvas, initSpaceCanvas, ensureSpaceCanvas, materializeSpaceCanvas,
  moveSpaceFolder, deleteSpaceFolder, saveAttachment, createPage, readPage, listPages,
  getSkillSchedule, listSkillSchedules, importSkillSchedules, saveSkillSchedule,
  clearSkillSchedule, deleteSkillSchedule, claimScheduledRun,
  recordScheduledRunLaunch, completeScheduledRun, failScheduledRun,
  bindArtifact, publishArtifact, acknowledgeArtifactPublication, setArtifactStatus, getArtifact, listArtifacts,
  writeArtifactFile,
} = commands;

/** Only idle maintenance is admitted, and new foreground work interrupts it. */
export async function compactOldSegments(...args: Parameters<StorageCommands['compactOldSegments']>): Promise<Awaited<ReturnType<StorageCommands['compactOldSegments']>>> {
  if (pending.size || closing || barrier) return { ran: false, reason: 'interrupted' };
  Atomics.store(interrupt, 0, 0);
  return request('compactOldSegments', args);
}

export type { SubagentRecordRow, SubagentToolCallRow } from './database';
