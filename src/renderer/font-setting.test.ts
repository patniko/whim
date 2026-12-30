// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FONT_OPTIONS } from '../shared/fonts';
import { applyFont, initFontSetting } from './font-setting';
import { mountFontPicker } from './settings/font-picker';

function setup(stored: unknown = 'default') {
  let notify: (font: string) => void = () => {};
  const api = {
    getSetting: vi.fn(async () => stored),
    setSetting: vi.fn(async (_key: string, _value: string): Promise<{ ok: true } | { error: string }> => ({ ok: true })),
    onFontChanged: vi.fn((callback: (font: string) => void) => { notify = callback; return () => {}; }),
    listInstalledFonts: vi.fn(async () => FONT_OPTIONS.slice(2).map(font => font.label as string)),
  };
  return { api, notify: (font: string) => notify(font) };
}

function trigger() {
  return document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
}

function key(value: string) {
  trigger().dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }));
}

beforeEach(() => {
  document.body.innerHTML = `
    <label id="font-setting-label">Font</label>
    <div id="font-setting"></div>
    <div id="font-setting-error" role="alert" hidden></div>
    <button id="outside">Outside</button>`;
  document.documentElement.removeAttribute('style');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('font setting', () => {
  it('renders every option and the saved label in its own font', async () => {
    await mountFontPicker(setup('georgia').api);
    const options = document.querySelectorAll<HTMLElement>('[role="option"]');
    expect(options).toHaveLength(FONT_OPTIONS.length);
    FONT_OPTIONS.forEach(font => {
      const option = document.getElementById(`font-option-${font.id}`)!;
      const expected = document.createElement('span');
      expected.style.fontFamily = font.family;
      expect(option.textContent).toBe(font.label);
      expect(option.style.fontFamily).toBe(expected.style.fontFamily);
      expect(option.getAttribute('aria-selected')).toBe(String(font.id === 'georgia'));
    });
    expect(trigger().textContent).toBe('Georgia');
    expect(trigger().style.fontFamily).toBe(document.getElementById('font-option-georgia')!.style.fontFamily);
    expect(document.documentElement.style.getPropertyValue('--font-body')).toBe('Georgia, serif');
    expect(document.documentElement.style.getPropertyValue('--font-heading')).toBe('Georgia, serif');
  });

  it('saves a clicked option and closes the list', async () => {
    const { api } = setup();
    await mountFontPicker(api);
    trigger().click();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    document.getElementById('font-option-fraunces')!.click();
    await vi.waitFor(() => expect(trigger().textContent).toBe('Fraunces'));
    expect(api.setSetting).toHaveBeenCalledWith('font', 'fraunces');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('supports arrows, Home/End, type-ahead, and keyboard selection', async () => {
    const { api } = setup();
    await mountFontPicker(api);
    key('ArrowDown');
    key('ArrowDown');
    expect(trigger().getAttribute('aria-activedescendant')).toBe('font-option-fraunces');
    key('End');
    expect(trigger().getAttribute('aria-activedescendant')).toBe('font-option-verdana');
    key('Home');
    expect(trigger().getAttribute('aria-activedescendant')).toBe('font-option-default');
    key('ArrowUp');
    expect(trigger().getAttribute('aria-activedescendant')).toBe('font-option-verdana');
    key('g');
    key('Enter');
    await vi.waitFor(() => expect(api.setSetting).toHaveBeenCalledWith('font', 'georgia'));
  });

  it('dismisses without saving on Escape, Tab, and outside clicks', async () => {
    const { api } = setup();
    await mountFontPicker(api);
    const bubbling = vi.fn();
    document.body.addEventListener('keydown', bubbling);
    trigger().click();
    key('ArrowDown');
    key('Escape');
    expect(bubbling).not.toHaveBeenCalled();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    trigger().click();
    key('Tab');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    trigger().click();
    document.getElementById('outside')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(api.setSetting).not.toHaveBeenCalled();
    document.body.removeEventListener('keydown', bubbling);
  });

  it('updates from other windows without writing the setting back', async () => {
    const { api, notify } = setup();
    await mountFontPicker(api);
    notify('verdana');
    expect(trigger().textContent).toBe('Verdana');
    expect(document.documentElement.style.getPropertyValue('--font-body')).toBe('Verdana, sans-serif');
    expect(api.setSetting).not.toHaveBeenCalled();
  });

  it('does not overwrite a live change with an older startup read', async () => {
    const { api, notify } = setup();
    let resolve!: (value: unknown) => void;
    api.getSetting.mockReturnValue(new Promise(done => { resolve = done; }));
    const loading = mountFontPicker(api);
    notify('georgia');
    resolve('default');
    await loading;
    expect(trigger().textContent).toBe('Georgia');
  });

  it.each([
    ['a refused font', () => Promise.resolve({ error: 'That font is not installed any more.' }), false],
    // The window's own notice reports this one, with Retry and Discard.
    ['a save that failed', () => Promise.reject(new Error('disk full')), true],
  ])('retains the previous selection after %s', async (_case, answer, hidden) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { api } = setup('georgia');
    api.setSetting.mockImplementation(answer);
    await mountFontPicker(api);
    trigger().click();
    document.getElementById('font-option-arial')!.click();
    await vi.waitFor(() => expect(trigger().disabled).toBe(false));
    expect(document.getElementById('font-setting-error')!.hidden).toBe(hidden);
    expect(trigger().textContent).toBe('Georgia');
    expect(document.documentElement.style.getPropertyValue('--font-body')).toBe('Georgia, serif');
  });

  it('reports failed loads and still allows a new selection', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { api } = setup();
    api.getSetting.mockRejectedValue(new Error('unavailable'));
    await mountFontPicker(api);
    expect(document.getElementById('font-setting-error')!.hidden).toBe(false);
    expect(trigger().disabled).toBe(false);
  });

  it('applies fonts in windows without a Settings control', async () => {
    document.body.innerHTML = '';
    const { api, notify } = setup('arial');
    await initFontSetting(api);
    expect(document.documentElement.style.getPropertyValue('--font-body')).toBe('Arial, Helvetica, sans-serif');
    notify('georgia');
    expect(document.documentElement.style.getPropertyValue('--font-body')).toBe('Georgia, serif');
  });

  it('restores the original body and heading fonts for default or invalid choices', () => {
    applyFont('georgia');
    expect(applyFont('default')).toBe('default');
    expect(document.documentElement.style.getPropertyValue('--font-body')).toBe(FONT_OPTIONS[0].family);
    expect(document.documentElement.style.getPropertyValue('--font-heading')).toBe(FONT_OPTIONS[1].family);
    expect(applyFont('invalid')).toBe('default');
  });

  it('lists hundreds of installed families alphabetically with individual previews', async () => {
    const { api } = setup();
    const names = Array.from({ length: 400 }, (_, i) => `Custom Font ${String(i).padStart(3, '0')}`);
    api.listInstalledFonts.mockResolvedValue([...names].reverse());
    await mountFontPicker(api);
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.map(option => option.textContent)).toEqual(['Default (System)', 'Fraunces', ...names]);
    options.slice(2).forEach((option, index) => {
      const expected = document.createElement('span');
      expected.style.fontFamily = `"${names[index]}", sans-serif`;
      expect(option.style.fontFamily).toBe(expected.style.fontFamily);
    });
  });

  it('jumps by a multi-word name and saves an installed font', async () => {
    const { api } = setup();
    api.listInstalledFonts.mockResolvedValue(['Apex New', 'Apex Serif']);
    await mountFontPicker(api);
    trigger().click();
    for (const char of 'Apex S') key(char);
    key('Enter');
    await vi.waitFor(() => expect(trigger().textContent).toBe('Apex Serif'));
    expect(api.setSetting).toHaveBeenCalledWith('font', 'local:Apex Serif');
    expect(document.documentElement.style.getPropertyValue('--font-body')).toBe('"Apex Serif", sans-serif');
  });

  it('marks an uninstalled saved font without discarding the preference', async () => {
    const { api } = setup('local:Removed Font');
    await mountFontPicker(api);
    const selected = document.querySelector('[aria-selected="true"]')!;
    expect(selected.textContent).toBe('Removed Font (not installed)');
    expect(trigger().textContent).toBe('Removed Font');
    expect(api.setSetting).not.toHaveBeenCalled();
  });

  it('refreshes new fonts on reopening and does not reopen a dismissed popup', async () => {
    const { api } = setup();
    await mountFontPicker(api);
    let resolve!: (names: string[]) => void;
    api.listInstalledFonts.mockReturnValue(new Promise(done => { resolve = done; }));
    trigger().click();
    key('Escape');
    resolve(['Newly Installed']);
    await vi.waitFor(() => expect(document.querySelector('[role="listbox"]')!.textContent).toContain('Newly Installed'));
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('surfaces font discovery failures and retries instead of silently showing a fixed list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { api } = setup();
    api.listInstalledFonts.mockRejectedValueOnce(new Error('font service unavailable'));
    await mountFontPicker(api);
    const error = document.getElementById('font-setting-error')!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain('Could not load installed fonts');
    trigger().click();
    await vi.waitFor(() => expect(error.hidden).toBe(true));
    expect(api.listInstalledFonts).toHaveBeenCalledTimes(2);
  });
});
