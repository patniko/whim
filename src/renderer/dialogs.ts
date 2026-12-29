/**
 * Questions asked in a dialog inside the page. Electron has no `prompt()`, and
 * its `confirm()` takes focus from the pane, which then hides itself.
 */

interface DialogText {
  title: string;
  detail?: string;
  /** What the button does, such as "Delete space". */
  confirm: string;
  cancel?: string;
  danger?: boolean;
}

function show({ title, detail, confirm, cancel = 'Cancel', danger = false }: DialogText, field?: HTMLInputElement): Promise<boolean> {
  const dialog = document.createElement('dialog');
  const form = document.createElement('form');
  const heading = document.createElement('h2');
  heading.id = 'whim-dialog-title';
  heading.textContent = title;
  dialog.setAttribute('aria-labelledby', heading.id);
  form.append(heading);
  if (detail) {
    const text = document.createElement('p');
    text.id = 'whim-dialog-detail';
    text.textContent = detail;
    dialog.setAttribute('aria-describedby', text.id);
    form.append(text);
  }
  if (field) {
    field.className = 'persona-form-input';
    field.setAttribute('aria-labelledby', heading.id);
    const row = document.createElement('div');
    row.className = 'persona-form-row';
    row.append(field);
    form.append(row);
  }
  const buttons = document.createElement('div');
  buttons.className = 'persona-form-actions';
  const no = document.createElement('button');
  no.type = 'button';
  no.className = 'workspace-btn';
  no.textContent = cancel;
  const yes = document.createElement('button');
  yes.type = 'submit';
  yes.className = danger ? 'workspace-btn danger' : 'persona-form-save';
  yes.textContent = confirm;
  buttons.append(no, yes);
  form.append(buttons);
  dialog.append(form);
  document.body.append(dialog);

  return new Promise(resolve => {
    const finish = (accepted: boolean): void => {
      if (!dialog.isConnected) return;
      dialog.close();
      dialog.remove();
      resolve(accepted);
    };
    form.addEventListener('submit', event => { event.preventDefault(); finish(true); });
    no.addEventListener('click', () => finish(false));
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
    dialog.addEventListener('click', event => { if (event.target === dialog) finish(false); });
    // Keys pressed here are not for the canvas or list behind the dialog.
    dialog.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    dialog.showModal();
    // Enter should never destroy something just because the dialog appeared.
    (field ?? (danger ? no : yes)).focus();
    field?.select();
  });
}

export function askToConfirm(text: DialogText): Promise<boolean> {
  return show(text);
}

/** Resolves with what was typed, or null when there was nothing or it was cancelled. */
export async function askForText(text: DialogText & { value?: string }): Promise<string | null> {
  const field = document.createElement('input');
  field.type = 'text';
  field.value = text.value ?? '';
  return await show(text, field) ? field.value.trim() || null : null;
}
