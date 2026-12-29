import type { WhimAPI } from '../../shared/whim-api';
import type { FormDrafts } from '../save-lifecycle';
import { describeError } from '../lib/describe-error';

/** What every settings tab needs from the window it lives in. */
export interface SettingsContext {
  api: WhimAPI;
  drafts: FormDrafts;
  /** Show a message at the bottom of the window. Errors stay until the next message. */
  showStatus(message: string, isError?: boolean): void;
}

type Attributes = { [name: `aria-${string}`]: string | undefined; role?: string };
type Child = Node | string | null;

/** Create an element. `aria-…` and `role` become attributes, everything else a property. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Omit<Partial<HTMLElementTagNameMap[K]>, keyof Attributes> & Attributes,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (name === 'role' || name.startsWith('aria-')) node.setAttribute(name, String(value));
    else Reflect.set(node, name, value);
  }
  node.append(...children.filter(child => child !== null));
  return node;
}

/** A button. One that shows only an icon or a symbol needs a name. */
export function button(content: string | SVGElement, className: string, onClick: () => unknown, name?: string): HTMLButtonElement {
  const node = el('button', { type: 'button', className }, content);
  if (name) {
    node.title = name;
    node.setAttribute('aria-label', name);
  }
  node.addEventListener('click', onClick);
  return node;
}

let fieldCount = 0;

/** A labelled control. The hint is read out with it. */
export function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  control.id ||= `settings-field-${++fieldCount}`;
  const row = el('div', { className: 'persona-form-row' },
    el('label', { className: 'persona-form-label', htmlFor: control.id, textContent: label }), control);
  if (hint) {
    row.append(el('div', { className: 'persona-form-hint', id: `${control.id}-hint`, textContent: hint }));
    control.setAttribute('aria-describedby', `${control.id}-hint`);
  }
  return row;
}

export function select(options: Array<{ value: string; label: string }>, value: string): HTMLSelectElement {
  const node = el('select', { className: 'persona-form-select' },
    ...options.map(option => el('option', { value: option.value, textContent: option.label })));
  node.value = value;
  return node;
}

export interface FormFooter {
  error: HTMLElement;
  actions: HTMLElement;
  fail(message: string): void;
  /** Run a save with the buttons disabled. Answers and failures are shown in the form. */
  save<T extends object>(write: () => Promise<T | { error: string }>): Promise<T | null>;
}

/** The message line and buttons at the end of a form. */
export function formFooter(...buttons: HTMLElement[]): FormFooter {
  const error = el('div', { className: 'persona-form-error hidden', role: 'alert' });
  const actions = el('div', { className: 'persona-form-actions' }, ...buttons);
  const fail = (message: string) => {
    error.textContent = message;
    error.classList.toggle('hidden', !message);
  };
  return {
    error,
    actions,
    fail,
    async save<T extends object>(write: () => Promise<T | { error: string }>) {
      const controls = actions.querySelectorAll('button');
      controls.forEach(control => { control.disabled = true; });
      fail('');
      try {
        const result = await write();
        if (!('error' in result)) return result as T;
        fail(result.error);
      } catch (cause) {
        fail(describeError(cause));
      } finally {
        controls.forEach(control => { control.disabled = false; });
      }
      return null;
    },
  };
}

/** Ask before something that can't be undone. The button names the action, and Cancel has the focus. */
export function confirmAction(question: string, detail: string, action: string): Promise<boolean> {
  return new Promise(resolve => {
    const cancel = button('Cancel', 'workspace-btn', () => dialog.close());
    const dialog: HTMLDialogElement = el('dialog', { 'aria-labelledby': 'settings-confirm-title', 'aria-describedby': 'settings-confirm-detail' },
      el('h2', { id: 'settings-confirm-title', textContent: question }),
      el('p', { id: 'settings-confirm-detail', textContent: detail }),
      el('div', { className: 'persona-form-actions' }, cancel,
        button(action, 'workspace-btn danger', () => dialog.close('confirmed'))));
    // Escape closes the dialog on its own. It must not also close Settings.
    dialog.addEventListener('keydown', event => event.stopPropagation());
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue === 'confirmed');
    });
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}
