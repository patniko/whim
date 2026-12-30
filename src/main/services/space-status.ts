/**
 * Completing a space and bringing it back. Both change its status and move its
 * folder, so everything that does either goes through here.
 */
import { getSpace, updateSpace, updateSpaceCAS, logSpaceEvent, moveSpaceFolder, hasActiveAgentForSpace } from '../storage';
import type { Space } from '../../shared/types';
import { getConfigValue } from '../config';
import { scheduleAutoCommit } from '../workspace';

export type SpaceUpdates = Partial<
  Pick<Space, 'description' | 'body' | 'client' | 'due_at' | 'due_at_utc' | 'status' | 'attachments'>
>;

/**
 * Complete a space, then put its folder away. Folders are found wherever they
 * are, so when one can't be moved right now the space still works as it is.
 * `inUse` tells about workers that aren't in the database.
 */
export async function completeSpace(space: Space, updates: SpaceUpdates, inUse = false): Promise<Space | null> {
  const completed_at = new Date().toISOString();
  const updated = await updateSpace(space.id, { ...updates, status: 'done', completed_at });
  if (!updated) return null;
  await logSpaceEvent(space.id, 'completed', { due_at: updated.due_at, due_at_utc: updated.due_at_utc, completed_at });

  const workspace = getConfigValue('workspace');
  if (workspace) {
    // A worker's folder must not disappear while it writes there.
    if (updated.folder && !inUse && !await hasActiveAgentForSpace(space.id)) {
      await moveSpaceFolder(workspace, updated.folder, true)
        .catch(error => console.warn(`[space] Could not archive the folder of ${space.id}:`, error));
    }
    scheduleAutoCommit(workspace);
  }
  return updated;
}

/**
 * Bring a completed space back. The folder comes first: agents work in it, so an
 * open space must not be left without one. Rescheduling happens by itself, so it
 * does nothing if the space has changed since `space` was read.
 */
export async function reopenSpace(
  space: Space, updates: SpaceUpdates & { recurrence?: string | null }, event: 'unarchived' | 'recycled',
): Promise<Space | null> {
  const workspace = getConfigValue('workspace');
  if (workspace && space.folder) {
    try {
      await moveSpaceFolder(workspace, space.folder, false);
    } catch (error) {
      console.warn(`[space] Could not take the folder of ${space.id} out of the archive:`, error);
      throw new Error('This space could not be reopened because one of its files is in use. Close it in other apps and try again.');
    }
  }
  const changes = { status: 'captured' as const, ...updates, completed_at: null };
  const updated = event === 'recycled' ? await updateSpaceCAS(space.id, space.updated_at, changes) : await updateSpace(space.id, changes);
  if (!updated) {
    if (workspace && space.folder && (await getSpace(space.id))?.status === 'done') await moveSpaceFolder(workspace, space.folder, true);
    return null;
  }
  await logSpaceEvent(space.id, event, event === 'recycled'
    ? { due_at: updated.due_at, due_at_utc: updated.due_at_utc, recurrence_json: updated.recurrence } : {});
  if (workspace) scheduleAutoCommit(workspace);
  return updated;
}
