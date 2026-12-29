import { webAccessFor } from '../../shared/web-access';

/**
 * Controls for things that only the desktop app can do, and what they need.
 * They stay hidden for as long as a browser may not do that.
 */
export const DESKTOP_CONTROLS: ReadonlyArray<readonly [selector: string, channel: string]> = [
  ['#settings-btn', 'settings-window:open'],
  ['#pin-btn', 'window:set-pinned'],
  ['#remote-btn', 'app:set-remote'],
  ['#canvas-open-folder', 'canvas:open-folder'],
  ['#canvas-pin-top', 'canvas-window:set-always-on-top'],
  ['.canvas-share-dropdown > :not(#canvas-copy-md)', 'canvas:share'],
  ['.skill-action[title="Open folder"]', 'skill:open-folder'],
  ['.sandbox-block-btn-edit', 'main-window:open-persona-sandbox-editor'],
];

export function desktopControlStyles(): string {
  const hidden = DESKTOP_CONTROLS.filter(([, channel]) => webAccessFor(channel) !== 'allow').map(([selector]) => selector);
  // A file attached to a chat is a path on the computer that runs whim, so a browser has none to give.
  hidden.push('.chat-prompt-attach-btn');
  const rules = [`${hidden.join(', ')} { display: none !important; }`];
  // The logo stays. It just can't switch to another profile.
  if (webAccessFor('profiles:cycle') !== 'allow') rules.push('.brand-logo { pointer-events: none; }');
  return rules.join('\n');
}
