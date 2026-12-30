import type { HotkeyConfig } from './ipc-contract';

/** Every shortcut the user can change, in Electron accelerator syntax. */
export const DEFAULT_HOTKEYS: HotkeyConfig = {
  toggleWindow: 'CommandOrControl+Shift+Space',
  canvasPinToTop: 'CommandOrControl+Shift+T',
  canvasNewPage: 'CommandOrControl+Shift+N',
  popOutWindow: 'CommandOrControl+Enter',
  toggleSearch: 'Shift+Tab',
  switchProfile: 'CommandOrControl+Shift+P',
  close: 'Escape',
  navigateUp: 'Up',
  navigateDown: 'Down',
  openSubmit: 'Enter',
  stopRecording: 'Space',
};

export const HOTKEY_LABELS: Record<keyof HotkeyConfig, string> = {
  toggleWindow: 'Show or hide whim',
  canvasPinToTop: 'Keep canvas on top',
  canvasNewPage: 'New page',
  popOutWindow: 'Open in new window',
  toggleSearch: 'Search',
  switchProfile: 'Switch profile',
  close: 'Close or go back',
  navigateUp: 'Move up',
  navigateDown: 'Move down',
  openSubmit: 'Open selected item',
  stopRecording: 'Stop recording',
};

export const HOTKEY_GROUPS: Record<string, (keyof HotkeyConfig)[]> = {
  'Everywhere': ['toggleWindow'],
  'Side pane': ['toggleSearch', 'popOutWindow', 'switchProfile'],
  'Canvas': ['canvasNewPage', 'canvasPinToTop'],
  'Navigation': ['navigateUp', 'navigateDown', 'openSubmit', 'close', 'stopRecording'],
};
