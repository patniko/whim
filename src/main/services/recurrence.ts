import { evaluateRecurrence } from '../ai';
import { getSpace, updateSpaceCAS, logSpaceEvent, moveSpaceFolder } from '../storage';
import { getConfigValue } from '../config';
import { notifyAllWindows } from '../notify';
import { scheduleAutoCommit } from '../workspace';
import { workspaceCallback } from '../workspace-context';
import type { Space } from '../../shared/types';
import { reopenSpace } from './space-status';

const UNDO_WINDOW_MS = 5000;

/** Spaces that were just rescheduled, for as long as the user can take it back. */
const undoable = new Map<string, { completed: Space; rescheduled: Space; timer: ReturnType<typeof setTimeout> }>();

/**
 * Decide whether a completed space comes back, and if so reschedule it.
 *
 * It is rescheduled right away and undone on request, rather than after the
 * undo window, so quitting in those few seconds doesn't lose it.
 */
export async function handleRecurrence(space: Space): Promise<void> {
  try {
    const result = await evaluateRecurrence({
      raw_text: space.raw_text,
      description: space.description,
      due_at: space.due_at,
      due_at_utc: space.due_at_utc,
      completed_at: space.completed_at!,
    });

    const completed = await getSpace(space.id);
    // Changed, reopened or deleted while the model was thinking.
    if (completed?.updated_at !== space.updated_at) return;
    if (!result.should_recur) {
      if (completed.recurrence) await updateSpaceCAS(space.id, completed.updated_at, { recurrence: null });
      return;
    }

    const rescheduled = await reopenSpace(completed, {
      due_at: result.next_due,
      due_at_utc: result.next_due_utc,
      recurrence: JSON.stringify(result),
    }, 'recycled');
    if (!rescheduled) return;
    clearTimeout(undoable.get(space.id)?.timer);
    const timer = setTimeout(workspaceCallback(() => settle(space.id)), UNDO_WINDOW_MS);
    undoable.set(space.id, { completed, rescheduled, timer });
    notifyAllWindows('space:recurrence', { spaceId: space.id, result });
  } catch (err) {
    console.error('[recurrence] Evaluation failed:', err);
  }
}

/** End the undo window. Clients hide the offer and reload their lists. */
function settle(spaceId: string): void {
  clearTimeout(undoable.get(spaceId)?.timer);
  if (undoable.delete(spaceId)) notifyAllWindows('space:recurrence-applied', { spaceId });
}

/** Take a reschedule back: the space stays completed, as it was. */
export async function dismissRecurrence(spaceId: string): Promise<void> {
  const offer = undoable.get(spaceId);
  if (!offer) return;
  const { completed, rescheduled } = offer;
  const { due_at, due_at_utc, recurrence, completed_at } = completed;
  const undone = await updateSpaceCAS(spaceId, rescheduled.updated_at, { status: 'done', due_at, due_at_utc, recurrence, completed_at });
  if (undone) {
    await logSpaceEvent(spaceId, 'recurrence_dismissed', { recurrence_json: rescheduled.recurrence });
    const workspace = getConfigValue('workspace');
    if (workspace && completed.folder) {
      await moveSpaceFolder(workspace, completed.folder, true)
        .catch(error => console.warn(`[recurrence] Could not archive the folder of ${spaceId}:`, error));
      scheduleAutoCommit(workspace);
    }
  }
  settle(spaceId);
}

/** Withdraw the offer to undo, because the space is being used for something else. */
export const cancelPendingRecurrence = settle;
