import { FONT_OPTIONS, getFontOption, normalizeFontChoice, type FontChoice } from '../shared/fonts';
import type { WhimAPI } from '../shared/whim-api';

export function applyFont(value: unknown): FontChoice {
  const choice = normalizeFontChoice(value);
  const font = getFontOption(choice);
  document.documentElement.style.setProperty('--font-body', font.family);
  document.documentElement.style.setProperty('--font-heading', choice === 'default' ? FONT_OPTIONS[1].family : font.family);
  return choice;
}

/** Apply the stored font to this window and follow changes made in Settings. */
export async function initFontSetting(api: Pick<WhimAPI, 'getSetting' | 'onFontChanged'>): Promise<void> {
  let changed = false;
  api.onFontChanged(font => {
    changed = true;
    applyFont(font);
  });
  const stored = await api.getSetting('font');
  if (!changed) applyFont(stored);
}
