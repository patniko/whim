import type { WhimAPI } from '../shared/whim-api';
import { spaceStore } from './state/space-store';

/**
 * The one space the user is working on now, kept above every tab.
 *
 * The choice is saved with the workspace. Whether to show it is worked out
 * from the space itself, so finishing or deleting that space ends the focus
 * and undoing it brings the focus back.
 */

const SETTING = 'focused_intent';

export async function focusOn(api: Pick<WhimAPI, 'setSetting'>, spaceId: string | null): Promise<void> {
  spaceStore.setFocusedSpace(spaceId);
  await api.setSetting(SETTING, spaceId ?? '');
}

export async function loadFocus(api: Pick<WhimAPI, 'getSetting' | 'getSpace'>, isCurrent: () => boolean): Promise<void> {
  const saved = await api.getSetting(SETTING);
  if (!isCurrent() || typeof saved !== 'string' || !saved || spaceStore.getState().focusedSpaceId) return;
  spaceStore.setFocusedSpace(saved);
  await refreshFocus(api, isCurrent);
}

/** The focused space is often not on the page being shown, so ask for it. */
export async function refreshFocus(api: Pick<WhimAPI, 'getSpace'>, isCurrent: () => boolean): Promise<void> {
  const { focusedSpaceId, spaces } = spaceStore.getState();
  if (!focusedSpaceId || spaces.some(({ id }) => id === focusedSpaceId)) return;
  const space = await api.getSpace(focusedSpaceId);
  if (isCurrent()) spaceStore.setFocusedSummary(focusedSpaceId, space ?? null);
}
