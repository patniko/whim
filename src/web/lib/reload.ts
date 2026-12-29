/** Fields the user typed in since the page loaded. */
const edited = new WeakSet<EventTarget>();
document.addEventListener('input', (event) => {
  if (event.target) edited.add(event.target);
}, true);

/** Whether reloading would lose something the user typed. Fields marked `data-autosave` guard themselves. */
function hasUnsavedText(): boolean {
  // Screens with unsaved work object to being left, so ask them.
  if (!window.dispatchEvent(new Event('beforeunload', { cancelable: true }))) return true;
  const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    'textarea:not([data-autosave]), input:not([type="checkbox"], [type="radio"], [type="search"])',
  );
  return [...fields].some((field) => edited.has(field) && field.value.trim() !== '');
}

/** Reload, or leave it to the user when that would lose something they typed. */
export function reloadWhenSafe(reason: string): void {
  if (!hasUnsavedText()) {
    window.location.reload();
    return;
  }
  if (document.querySelector('.web-notice.reload')) return;
  const notice = document.createElement('div');
  notice.className = 'web-notice reload';
  notice.setAttribute('role', 'alert');
  notice.textContent = `${reason} Copy anything you want to keep, then reload.`;
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = 'Reload';
  reload.addEventListener('click', () => window.location.reload());
  notice.append(reload);
  document.body.append(notice);
}

export const WORKSPACE_CHANGED = 'whim switched to another workspace.';
