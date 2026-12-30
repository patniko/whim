/**
 * Opening, switching and closing the workspace, one at a time. Startup, profile
 * switches and quitting all go through here.
 */
import * as fs from 'fs';
import { BrowserWindow } from 'electron';
import type { StorageStatus } from '../shared/ipc-contract';
import { clearWorkspaceAgentState, reconcileStaleAgents, stopWorkspaceAgents } from './agent-service';
import { initCopilot, shutdownCopilot } from './ai';
import { closeAllArtifactWindows } from './canvas/artifact-window';
import { stopAllWatchers } from './canvas-watcher';
import { restoreActiveCloudPollers, stopAllCloudPollers } from './cloud-agent-poller';
import { getActiveProfileId, getConfigValue, setActiveProfile, setConfigValue } from './config';
import { startGitSync, stopGitSync } from './git-sync';
import { flushEditors } from './lifecycle';
import { notifyAllWindows } from './notify';
import { drainProducers, pauseWorkspaceCommands } from './producer-tasks';
import { startScheduler, stopScheduler } from './services/scheduler';
import { startReadingSpaces, stopReadingSpaces } from './services/space-reading';
import { startSkillWatcher, stopSkillWatcher } from './skill-watcher';
import {
  closeDatabase, getStorageGeneration, getStorageReadiness, initDatabase, initWorkspace, isInitialized,
  syncCanvasContent, withWorkspaceContext,
} from './storage';
import { startStorageMaintenance, stopStorageMaintenance } from './storage-maintenance';
import { syncWebRemoteServer } from './web/server';
import { closeWorkspaceWindows, getMainWindow } from './window-manager';
import { attempt, withTimeout } from './with-timeout';
import { canStartHistory, commitNow, drainGitOperations, getDbPath, getLogRoot, startHistory } from './workspace';

/** How long one part may take to stop before the rest carries on without it. */
const STOP_LIMIT_MS = 5_000;
/** Closing storage writes out what is still queued, so it gets longer. */
const CLOSE_STORAGE_LIMIT_MS = 15_000;
const FOLDER_CHECK_LIMIT_MS = 5_000;

/** Why the configured workspace isn't open, in words for the user. */
export interface WorkspaceProblem {
  folder: string;
  reason: string;
}

/** An error whose message is meant for the user. */
class WorkspaceError extends Error {}

let opened: string | null = null;
let problem: WorkspaceProblem | null = null;
let quitting = false;
let queue: Promise<unknown> = Promise.resolve();
let copilotStopping: Promise<void> | null = null;

function isWorkspaceOpen(dir: string): boolean {
  return opened === dir && isInitialized();
}

export function getWorkspaceProblem(): WorkspaceProblem | null {
  return problem;
}

export function getStorageStatus(): StorageStatus {
  const status = getStorageReadiness();
  return problem ? { ...status, state: 'failed' } : status;
}

/** Whether a folder can be reached right now. One on a network drive can take minutes to say no. */
export async function isFolderAvailable(dir: string): Promise<boolean> {
  try {
    return (await withTimeout(fs.promises.stat(dir), FOLDER_CHECK_LIMIT_MS, 'No answer')).isDirectory();
  } catch {
    return false;
  }
}

/** What went wrong while opening a workspace, for the user. */
export function describeWorkspaceError(error: unknown): string {
  if (error instanceof WorkspaceError) return error.message;
  const text = error instanceof Error ? error.message : String(error);
  if (/EACCES|EPERM|not permitted/.test(text)) {
    return process.platform === 'darwin'
      ? "whim isn't allowed to use this folder. Allow it in System Settings → Privacy & Security → Files and Folders, then try again."
      : "whim isn't allowed to use this folder. Check the folder's permissions, then try again.";
  }
  if (/EROFS|readonly|read-only/.test(text)) return 'This folder is read-only. Make it writable, then try again.';
  if (/ENOSPC|disk is full/.test(text)) return 'The disk is full. Free up some space, then try again.';
  if (/database is locked/.test(text)) return 'Another program is using this workspace. Close it, then try again.';
  return 'Something went wrong while opening it. Try again, or restart whim.';
}

/** Switches wait for each other, and none starts once whim is quitting. */
function inTurn<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(() => {
    if (quitting) throw new WorkspaceError('whim is closing.');
    return task();
  });
  queue = result.catch(() => {});
  return result;
}

/**
 * Open the workspace named in the settings. When that fails it stays there,
 * since the folder may only be out of reach for now, and `getWorkspaceProblem`
 * says what is wrong.
 */
export function openConfiguredWorkspace(): Promise<void> {
  return inTurn(async () => {
    const dir = getConfigValue('workspace');
    if (!dir || isWorkspaceOpen(dir)) return;
    try {
      if (opened) await stopWorkspace();
      await open(dir);
      problem = null;
    } catch (error) {
      console.error('[workspace] Could not open the workspace:', error);
      problem = { folder: dir, reason: describeWorkspaceError(error) };
      return;
    } finally {
      restartCopilot();
    }
    withWorkspaceContext(() => notifyAllWindows('workspace:changed', dir));
    startServices(dir);
    void attempt('Starting remote web access', syncWebRemoteServer);
  });
}

/**
 * Open `dir` instead of the current workspace, or no workspace for null. When
 * that fails the current one is opened again and this rejects;
 * `describeWorkspaceError` turns the reason into words.
 */
export function switchWorkspace(dir: string | null, profileId: string | null): Promise<void> {
  return inTurn(async () => {
    if (dir && isWorkspaceOpen(dir) && getActiveProfileId() === profileId) return;
    // Look before letting go of the workspace that works.
    if (dir) await requireFolder(dir);
    const previous = opened;
    // With no workspace open, what is typed in the panel has nowhere to go yet.
    // It stays there, and can be saved in the new workspace.
    const windows = BrowserWindow.getAllWindows().filter(win => previous || win !== getMainWindow());
    const release = await flushEditors('workspace', windows).catch(error => {
      throw new WorkspaceError(`Some changes aren't saved. ${(error as Error).message}`);
    });
    const resume = pauseWorkspaceCommands();
    const restoreWatchers = stopAllWatchers();
    try {
      if (previous) await stopWorkspace();
      try {
        if (dir) await open(dir);
      } catch (error) {
        if (previous) await reopen(previous, restoreWatchers);
        throw error;
      }
      setActiveProfile(profileId);
      setConfigValue('workspace', dir);
      problem = null;
      closeWorkspaceWindows();
      closeAllArtifactWindows();
      withWorkspaceContext(() => notifyAllWindows('workspace:changed', dir));
    } finally {
      resume();
      release();
      restartCopilot();
    }
    if (dir) startServices(dir);
    // Remote web access needs a workspace, so it starts and stops with one.
    if (!previous || !dir) void attempt('Updating remote web access', syncWebRemoteServer);
  });
}

/** Close the workspace because whim is quitting. No part of it can hold that up for long. */
export async function closeWorkspaceForQuit(): Promise<void> {
  quitting = true;
  pauseWorkspaceCommands();
  await attempt('Waiting for the workspace to open', () => queue, STOP_LIMIT_MS);
  stopAllWatchers();
  await stopWorkspace();
}

async function requireFolder(dir: string): Promise<void> {
  if (!await isFolderAvailable(dir)) {
    throw new WorkspaceError("The folder can't be found. If it's on an external or network drive, connect the drive and try again.");
  }
}

async function open(dir: string): Promise<void> {
  // Setting up a workspace creates what is missing, even the folder itself.
  await requireFolder(dir);
  try {
    const isNew = canStartHistory(dir);
    await withWorkspaceContext(() => initWorkspace(dir));
    await withWorkspaceContext(() => initDatabase(getDbPath(dir), getLogRoot(dir)));
    opened = dir;
    // Without Git there is no history, but everything else works.
    if (isNew) void withWorkspaceContext(() => startHistory(dir));
  } catch (error) {
    await closeDatabase().catch(() => {}); // The first error says why.
    throw error;
  }
}

async function reopen(dir: string, restoreWatchers: () => Promise<void>): Promise<void> {
  try {
    await open(dir);
  } catch (error) {
    console.error('[workspace] Could not go back to the previous workspace:', error);
    problem = { folder: dir, reason: describeWorkspaceError(error) };
    return;
  }
  startServices(dir);
  void attempt('Following open canvases again', () => withWorkspaceContext(restoreWatchers));
}

/** The workspace is usable without any of these, so none of them can keep it from opening. */
function startServices(dir: string): void {
  const generation = getStorageGeneration();
  const start = (service: string, run: () => unknown) => {
    void withWorkspaceContext(async () => { await run(); }).catch(error => {
      // Closing the workspace interrupts whatever is still starting.
      if (isInitialized() && generation === getStorageGeneration()) console.error(`[workspace] ${service} did not start:`, error);
    });
  };
  start('The search index', () => syncCanvasContent(dir));
  start('Skills and their schedules', async () => {
    await startSkillWatcher(dir);
    // Only now: the scheduler switches off the schedule of a skill that isn't in the index.
    if (opened === dir) await startScheduler();
  });
  start('Storage maintenance', () => startStorageMaintenance(dir));
  start('Git sync', startGitSync);
  start('Reading new spaces', () => startReadingSpaces(dir));
  start('Closing interrupted workers', reconcileStaleAgents);
  start('Following cloud agents', restoreActiveCloudPollers);
}

/** Stop everything that uses the workspace, then close it. Carries on past any part that fails. */
async function stopWorkspace(): Promise<void> {
  const dir = opened;
  opened = null;
  stopStorageMaintenance();
  stopAllCloudPollers();
  stopSkillWatcher();
  stopGitSync();
  stopScheduler();
  stopReadingSpaces();
  await attempt('Stopping workers', stopWorkspaceAgents, STOP_LIMIT_MS);
  // Ends every session that is still running.
  copilotStopping = attempt('Stopping Copilot', shutdownCopilot);
  await attempt('Waiting for Copilot to stop', () => copilotStopping, STOP_LIMIT_MS);
  await drainProducers(STOP_LIMIT_MS);
  clearWorkspaceAgentState();
  if (dir && quitting) await attempt('Saving a version of the workspace', () => commitNow(dir), STOP_LIMIT_MS);
  await attempt('Waiting for Git', drainGitOperations, STOP_LIMIT_MS);
  // Another workspace can't open until this has finished, but whim can quit.
  await attempt('Closing storage', closeDatabase, quitting ? CLOSE_STORAGE_LIMIT_MS : undefined);
}

/** Copilot stops with a workspace. Start it again, but never while it is still stopping. */
function restartCopilot(): void {
  if (!quitting) void copilotStopping?.then(() => attempt('Starting Copilot', initCopilot));
  copilotStopping = null;
}
