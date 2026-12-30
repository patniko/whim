import { DEFAULT_HOTKEYS, HOTKEY_GROUPS, HOTKEY_LABELS } from '../../shared/hotkeys';
import type { HotkeyConfig } from '../../shared/ipc-contract';
import {
  acceleratorsConflict,
  conflictingHotkey,
  formatAccelerator,
  keyboardEventToAccelerator,
  modifierEventToAccelerator,
} from '../lib/hotkeys';
import { describeError } from '../lib/describe-error';
import { icon } from '../lib/icon';
import { button, el, type SettingsContext } from './dom';

type HotkeyName = keyof HotkeyConfig;
type Answer = { ok: true } | { error: string };

export function mountShortcuts(
  ctx: SettingsContext,
  options: { current: () => Record<string, string>; reload: () => Promise<void> },
) {
  const list = document.getElementById('hotkeys-list')!;
  /** Ends the recording in progress. Every way of leaving a shortcut has to call it, or the next key typed is taken. */
  let stopRecording: (() => void) | null = null;
  let message: { name: string; text: string } | null = null;
  let globalWorks = true;

  function render(): void {
    stopRecording?.();
    const hotkeys = options.current();
    const focused = document.activeElement?.closest<HTMLElement>('.hotkey-row')?.dataset.hotkey;
    list.replaceChildren(...Object.entries(HOTKEY_GROUPS).flatMap(([title, names]) => [
      el('h3', { className: 'hotkey-group-title', textContent: title }),
      ...names.map(name => row(name, hotkeys[name] ?? DEFAULT_HOTKEYS[name])),
    ]));
    if (focused) list.querySelector<HTMLElement>(`[data-hotkey="${focused}"] .hotkey-binding`)?.focus();
  }

  function row(name: HotkeyName, accelerator: string): HTMLElement {
    const label = HOTKEY_LABELS[name];
    const isDefault = acceleratorsConflict(accelerator, DEFAULT_HOTKEYS[name], navigator.platform);
    const binding = button(formatAccelerator(accelerator, navigator.platform), 'hotkey-binding', () => record(name, binding));
    binding.classList.toggle('modified', !isDefault);
    binding.setAttribute('aria-label', `${label}: ${binding.textContent}. Change`);
    binding.title = 'Change';
    const reset = button(icon('rotate-ccw'), 'row-action', () => {
      void change(name, DEFAULT_HOTKEYS[name], () => ctx.api.resetHotkeys(name));
    }, `Reset ${label} to default`);
    reset.classList.toggle('hidden', isDefault);
    const node = el('div', { className: 'hotkey-row' }, el('div', { className: 'hotkey-label', textContent: label }), reset, binding);
    node.dataset.hotkey = name;
    const text = message?.name === name ? message.text
      : name === 'toggleWindow' && !globalWorks ? 'Another app is using this shortcut, so it does not work. Choose a different one.' : '';
    if (text) node.append(el('div', { className: 'hotkey-conflict', role: 'alert', textContent: text }));
    return node;
  }

  /** A refused shortcut is shown beside the row and forgotten: the old one still works. */
  async function change(name: string, accelerator: string | null, write: () => Promise<Answer>): Promise<void> {
    const taken = accelerator && conflictingHotkey(options.current(), accelerator, name, navigator.platform);
    message = null;
    if (taken) message = { name, text: `"${taken}" already uses that shortcut. Try another one.` };
    else {
      try {
        const result = await write();
        if ('error' in result) message = { name, text: result.error };
      } catch (error) {
        message = { name, text: describeError(error) };
      }
    }
    await load();
  }

  function record(name: HotkeyName, binding: HTMLButtonElement): void {
    stopRecording?.();
    binding.parentElement!.querySelector('.hotkey-conflict')?.remove();
    const before = binding.textContent;
    const prompt = 'Press keys…';
    binding.classList.add('recording');
    binding.textContent = prompt;

    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      // Enter opened the recording and may still be held down.
      if (event.repeat) return;
      if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        stopRecording?.();
        return;
      }
      const accelerator = keyboardEventToAccelerator(event, navigator.platform);
      if (!accelerator) {
        const held = modifierEventToAccelerator(event, navigator.platform);
        binding.textContent = held ? `${formatAccelerator(held, navigator.platform)}…` : prompt;
        return;
      }
      stopRecording?.();
      void change(name, accelerator, () => ctx.api.setHotkey(name, accelerator));
    };
    stopRecording = () => {
      stopRecording = null;
      document.removeEventListener('keydown', onKey, true);
      binding.classList.remove('recording');
      binding.textContent = before;
    };
    document.addEventListener('keydown', onKey, true);
  }

  // Clicking elsewhere, leaving the tab, switching apps and closing the window
  // all take the focus from the button, or hide the page.
  list.addEventListener('focusout', () => stopRecording?.());
  window.addEventListener('blur', () => stopRecording?.());
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopRecording?.(); });

  document.getElementById('hotkeys-reset-all')!.addEventListener('click', () => {
    void change('toggleWindow', null, () => ctx.api.resetHotkeys());
  });

  async function load(): Promise<void> {
    await options.reload();
    globalWorks = (await ctx.api.getToggleShortcutStatus()).registered;
    render();
  }

  return {
    load() {
      message = null;
      return load();
    },
    render,
  };
}
