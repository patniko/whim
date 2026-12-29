/**
 * Shared space mutation logic (update / delete / unarchive).
 *
 * Extracted so both the desktop IPC handlers (`space-handlers.ts`) and the web
 * remote gateway (`web/gateway.ts`) drive the exact same behavior — recurrence
 * evaluation on completion, folder archiving, AI refinement triggers, and folder
 * deletion — without duplicating the rules in two places.
 */
import { getSpace, updateSpace, deleteSpace, deleteSpaceFolder } from '../storage';
import type { Space } from '../../shared/types';
import { getConfigValue } from '../config';
import { scheduleAutoCommit } from '../workspace';
import { handleRecurrence, cancelPendingRecurrence } from './recurrence';
import { processSpaceInBackground } from './space-processing';
import { completeSpace, reopenSpace, type SpaceUpdates } from './space-status';
import { observeProducer } from '../producer-tasks';
import { notifyAllWindows } from '../notify';

/** Apply an update to a space, mirroring the desktop `space:update` handler. */
export async function applySpaceUpdate(id: string, updates: SpaceUpdates): Promise<Space | null> {
  const current = await getSpace(id);
  if (!current) return null;

  if (updates.status === 'done' && current.status !== 'done') {
    const { isAgentWorkingIn } = await import('../agent-service');
    const completed = await completeSpace(current, updates, isAgentWorkingIn(id));
    if (completed && (completed.due_at_utc || completed.due_at)) void observeProducer(handleRecurrence(completed));
    return completed;
  }
  if (updates.status && updates.status !== 'done' && current.status === 'done') {
    return reopenSpace(current, updates, 'unarchived');
  }

  const updated = await updateSpace(id, updates);
  // A space that was started blank has only now said what it is about.
  if (updated && updates.body?.trim() && !current.raw_text?.trim()) {
    void processSpaceInBackground(id, updates.body, updated.updated_at)
      .catch(error => console.error('[space:update] Enrichment failed:', error));
  }
  return updated;
}

/** Delete a space + its folder, mirroring the desktop `space:delete` handler. */
export async function deleteSpaceFull(id: string): Promise<boolean> {
  const current = await getSpace(id);
  cancelPendingRecurrence(id);
  await stopWorkers(id);
  const result = await deleteSpace(id);
  const workspace = getConfigValue('workspace');
  if (workspace) {
    if (current?.folder) {
      await deleteSpaceFolder(workspace, current.folder)
        .catch(error => console.warn(`[space] Some files of the deleted space ${id} are left in ${current.folder}:`, error));
    }
    scheduleAutoCommit(workspace);
  }
  if (result) {
    // Tell every window (e.g. a canvas popout editing this space) so they
    // discard in-memory content instead of later failing to save it back to
    // a folder that no longer exists.
    notifyAllWindows('space:deleted', { spaceId: id });
  }
  return result;
}

/** A worker would go on spending and writing into a folder that is about to disappear. */
async function stopWorkers(spaceId: string): Promise<void> {
  const { listAgentsPage, abortAgent } = await import('../agent-service');
  let cursor: string | undefined;
  do {
    const page = await listAgentsPage({ spaceId, includePages: true, activeOnly: true, cursor });
    for (const { agentId } of page.items) {
      await abortAgent(agentId).catch(error => console.warn(`[space] Could not stop worker ${agentId}:`, error));
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}

/** Restore a completed space back to active, mirroring `space:unarchive`. */
export async function unarchiveSpaceFull(id: string): Promise<Space | null> {
  const current = await getSpace(id);
  return current?.status === 'done' ? reopenSpace(current, {}, 'unarchived') : null;
}
