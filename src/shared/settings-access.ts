/**
 * Which settings a paired browser may read and write.
 *
 * Settings hold the updater configuration, sandbox defaults and the remote
 * access controls themselves, so opening them all would let anyone who reached
 * the remote widen their own privileges. The useful distinction is not the
 * channel, it is the key.
 *
 * Both lists are allowlists: an unrecognised key is refused. A setting added
 * later is invisible to the web until someone decides it should not be, which
 * is the safe direction for that decision to fail in.
 */

/**
 * Readable remotely. These describe how the interface should present itself,
 * plus the workspace location the renderer cannot start without.
 */
const READABLE_SETTINGS = new Set([
  'theme',
  'font',
  'focused_intent',
  'auto_hide_side_pane',
  'comment_trigger',
  'quick_start_completed',
  'onboarding_tips_seen',
  'model',
  'remoteAutoEnable',
  // A path, and so worth a moment's thought. It is already implied by the
  // content a paired device can legitimately read, and the renderer branches
  // on it during boot, so withholding it costs the whole interface and
  // protects nothing that isn't otherwise reachable.
  'workspace_root',
]);

/**
 * Writable remotely. Only what the user is looking at, never anything that
 * changes how whim or its agents behave.
 */
const WRITABLE_SETTINGS = new Set(['focused_intent', 'onboarding_tips_seen']);

export function canReadSetting(key: unknown): boolean {
  return typeof key === 'string' && READABLE_SETTINGS.has(key);
}

export function canWriteSetting(key: unknown): boolean {
  return typeof key === 'string' && WRITABLE_SETTINGS.has(key);
}
