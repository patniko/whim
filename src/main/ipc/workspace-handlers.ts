import { BrowserWindow, shell, type IpcMainInvokeEvent } from 'electron';
import { registerIpcHandler } from './registry';
import { askUser, showOpenDialog } from './dialog-utils';
import {
  getActiveProfileId, getConfigValue, getProfileById, getProfiles, removeProfileById, updateProfile,
  upsertProfileForPath, type WorkspaceProfile,
} from '../config';
import { refreshGitSync } from '../git-sync';
import { notifyAllWindows } from '../notify';
import { showFolder } from '../show-folder';
import {
  describeWorkspaceError, getStorageStatus, getWorkspaceProblem, isFolderAvailable, openConfiguredWorkspace,
  switchWorkspace,
} from '../open-workspace';
import { withWorkspaceContext } from '../storage';
import { transcribeAudio } from '../voice';
import { getMainWindow } from '../window-manager';
import { getDefaultProfileName, getGitSyncStatus, gitPull, gitPush, invalidateProfileNameCache, startHistory } from '../workspace';
import type { ProfilesState } from '../../shared/ipc-contract';

// ── Switching ───────────────────────────────────────────

/** Switch workspaces, or close the current one for null. Tells the user when that can't be done. */
async function switchTo(profile: WorkspaceProfile | null): Promise<boolean> {
  try {
    await switchWorkspace(profile?.path ?? null, profile?.id ?? null);
    return true;
  } catch (error) {
    console.error('[workspace] Could not switch workspaces:', error);
    await askUser(getMainWindow(), {
      message: profile ? `whim can't open ${await nameOf(profile)}` : "whim can't close this workspace",
      detail: describeWorkspaceError(error),
      buttons: ['OK'],
    });
    if (getWorkspaceProblem()) void recoverWorkspace();
    return false;
  } finally {
    await broadcastProfilesChanged();
  }
}

/** Open a folder as a profile. One that is new is forgotten again if that fails. */
async function openFolder(dir: string): Promise<WorkspaceProfile | null> {
  const known = new Set(getProfiles().map(profile => profile.id));
  const profile = upsertProfileForPath(dir);
  if (await switchTo(profile)) return profile;
  if (!known.has(profile.id)) {
    removeProfileById(profile.id);
    await broadcastProfilesChanged();
  }
  return null;
}

async function pickFolder(win: BrowserWindow | null): Promise<string | null> {
  const workspace = getConfigValue('workspace');
  const { canceled, filePaths } = await showOpenDialog(win, {
    title: 'Choose a workspace folder',
    properties: ['openDirectory', 'createDirectory'],
    ...(workspace ? { defaultPath: workspace } : {}),
  });
  return canceled ? null : filePaths[0] ?? null;
}

async function chooseWorkspace(event: IpcMainInvokeEvent): Promise<WorkspaceProfile | null> {
  const dir = await pickFolder(BrowserWindow.fromWebContents(event.sender));
  return dir ? openFolder(dir) : null;
}

let recovering = false;

/**
 * Open the configured workspace if it isn't, and help the user when that fails.
 * Runs at startup and each time the panel appears, so whim picks up again by
 * itself once the folder is back.
 */
export async function recoverWorkspace(): Promise<void> {
  if (recovering) return;
  recovering = true;
  try {
    await openConfiguredWorkspace();
    for (let problem = getWorkspaceProblem(); problem; problem = getWorkspaceProblem()) {
      const choice = await askUser(getMainWindow(), {
        message: "whim can't open your workspace",
        detail: `${problem.folder}\n\n${problem.reason}`,
        buttons: ['Try again', 'Choose another folder…', 'Not now'],
        dismiss: 2,
      });
      if (choice === 0) await openConfiguredWorkspace();
      else if (choice === 1) {
        const dir = await pickFolder(getMainWindow());
        if (dir) await openFolder(dir);
      } else return;
    }
  } finally {
    recovering = false;
  }
}

// ── Profiles ────────────────────────────────────────────

async function nameOf(profile: WorkspaceProfile): Promise<string> {
  return `“${profile.name ?? await getDefaultProfileName(profile.path)}”`;
}

/** Resolve the renderer-facing profile list (with computed display names). */
async function buildProfilesState(): Promise<ProfilesState> {
  const profiles = getProfiles();
  const resolved = await Promise.all(profiles.map(async (p) => ({
    id: p.id,
    path: p.path,
    name: p.name,
    displayName: p.name ?? await getDefaultProfileName(p.path),
    tint: p.tint,
  })));
  return { profiles: resolved, activeProfileId: getActiveProfileId() };
}

async function broadcastProfilesChanged(): Promise<void> {
  const state = await buildProfilesState();
  // Whoever asked for a switch still belongs to the workspace from before it.
  withWorkspaceContext(() => notifyAllWindows('profiles:changed', state));
}

/** Switch to the next profile whose folder is there, naming any that were skipped. */
async function cycleProfile(): Promise<{ ok: boolean; profileId?: string; message?: string }> {
  const profiles = getProfiles();
  const active = profiles.findIndex(profile => profile.id === getActiveProfileId());
  const others = [...profiles.slice(active + 1), ...profiles.slice(0, Math.max(active, 0))];
  const skipped: string[] = [];
  for (const profile of others) {
    if (!await isFolderAvailable(profile.path)) {
      skipped.push(await nameOf(profile));
      continue;
    }
    if (!await switchTo(profile)) return { ok: false };
    return {
      ok: true, profileId: profile.id,
      ...(skipped.length ? { message: `Skipped ${skipped.join(', ')}. The folder can't be found.` } : {}),
    };
  }
  return { ok: false, ...(skipped.length ? { message: `Can't switch to ${skipped.join(', ')}. The folder can't be found.` } : {}) };
}

async function removeProfile(id: string): Promise<{ ok: boolean }> {
  if (getActiveProfileId() === id) {
    let next: WorkspaceProfile | null = null;
    for (const profile of getProfiles()) {
      if (profile.id === id || !await isFolderAvailable(profile.path)) continue;
      next = profile;
      break;
    }
    if (!await switchTo(next)) return { ok: false };
  }
  removeProfileById(id);
  await broadcastProfilesChanged();
  return { ok: true };
}

export function registerWorkspaceHandlers(): void {
  registerIpcHandler('storage:status', () => getStorageStatus());

  registerIpcHandler('workspace:select', async (event) => {
    const profile = await chooseWorkspace(event);
    return { selected: !!profile, path: profile?.path ?? null };
  });

  // Returns whim to a fresh start. The profiles stay, so any can be opened again.
  registerIpcHandler('workspace:clear', async () => {
    await switchWorkspace(null, null).catch(error => { throw new Error(describeWorkspaceError(error)); });
    await broadcastProfilesChanged();
    return { ok: true as const };
  });

  // Open a folder in the system file manager
  registerIpcHandler('shell:openPath', (_event, folder: string) => showFolder(folder));

  // Open a URL in the user's default browser
  registerIpcHandler('shell:openExternal', async (_event, url: string) => {
    // Other kinds of link can start programs, and the address may come from an agent.
    if (!/^(https?|mailto):/i.test(url)) throw new Error('whim only opens web and mail links.');
    await shell.openExternal(url);
    return { ok: true as const };
  });

  registerIpcHandler('voice:transcribe', (_event, audioData: number[]) => transcribeAudio(audioData));

  // ── Workspace profile handlers ─────────────────────────

  registerIpcHandler('profiles:list', () => buildProfilesState());

  // Pick a directory, add it as a profile, and switch to it.
  registerIpcHandler('profiles:add', async (event) => {
    const profile = await chooseWorkspace(event);
    return { added: !!profile, profileId: profile?.id ?? null };
  });

  // Switch to an existing profile by id.
  registerIpcHandler('profiles:activate', async (_event, id: string) => {
    const profile = getProfileById(id);
    if (!profile) return { ok: false, error: 'not_found' };
    if (!await isFolderAvailable(profile.path)) return { ok: false, error: 'missing_path' };
    return await switchTo(profile) ? { ok: true } : { ok: false, error: 'open_failed' };
  });

  // Cycle to the next profile in order (used by the logo + hotkey).
  registerIpcHandler('profiles:cycle', () => cycleProfile());

  // Update a profile's name override and/or tint color.
  registerIpcHandler('profiles:update', async (_event, id: string, patch: { name?: string | null; tint?: string | null }) => {
    const updated = updateProfile(id, patch || {});
    if (!updated) return { ok: false };
    if ('name' in (patch || {})) invalidateProfileNameCache(updated.path);
    await broadcastProfilesChanged();
    return { ok: true };
  });

  // Remove a profile. If it was active, switch to another or go fresh-start.
  registerIpcHandler('profiles:remove', (_event, id: string) => removeProfile(id));

  // ── Git sync handlers ──────────────────────────────────

  registerIpcHandler('workspace:git-status', async () => {
    const workspace = getConfigValue('workspace');
    if (!workspace) return { available: false, branch: null, ahead: 0, behind: 0, unavailableReason: 'not-a-repo' as const };
    return getGitSyncStatus(workspace);
  });

  registerIpcHandler('workspace:git-push', async () => {
    const workspace = getConfigValue('workspace');
    if (!workspace) return { error: 'No workspace selected' };
    const result = await gitPush(workspace);
    refreshGitSync();
    return result;
  });

  registerIpcHandler('workspace:git-pull', async () => {
    const workspace = getConfigValue('workspace');
    if (!workspace) return { error: 'No workspace selected' };
    const result = await gitPull(workspace);
    refreshGitSync();
    return result;
  });

  registerIpcHandler('workspace:git-init', async () => {
    const workspace = getConfigValue('workspace');
    if (!workspace) return { error: 'No workspace selected' };
    const result = await startHistory(workspace);
    refreshGitSync();
    return result;
  });
}
