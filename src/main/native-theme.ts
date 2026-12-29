import { nativeTheme } from 'electron';
import { getConfigValue } from './config';

/** Window materials, menus and dialogs follow the theme chosen in whim, not only the one of the OS. */
export function applyNativeTheme(): void {
  const theme = getConfigValue('theme');
  nativeTheme.themeSource = theme === 'light' || theme === 'dark' ? theme : 'system';
}
