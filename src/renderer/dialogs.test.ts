// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { askForText, askToConfirm } from './dialogs';

afterEach(() => document.body.replaceChildren());

const dialog = () => document.querySelector('dialog')!;
const press = (key: string) => (document.activeElement ?? dialog())
  .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const submit = () => dialog().querySelector('form')!
  .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

describe('dialogs', () => {
  it('returns the typed name, trimmed, and null when there is none', async () => {
    const named = askForText({ title: 'New skill', confirm: 'Create', value: 'Standup' });
    const field = dialog().querySelector('input')!;
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('Standup');
    field.value = '  Weekly notes ';
    submit();
    expect(await named).toBe('Weekly notes');
    expect(document.querySelector('dialog')).toBeNull();

    const empty = askForText({ title: 'New skill', confirm: 'Create' });
    submit();
    expect(await empty).toBeNull();
  });

  it('cancels on Escape without the key reaching the page behind', async () => {
    const behind = vi.fn();
    document.addEventListener('keydown', behind);
    const answer = askForText({ title: 'New page', confirm: 'Create', value: 'Ideas' });
    press('Escape');
    expect(await answer).toBeNull();
    expect(behind).not.toHaveBeenCalled();
    document.removeEventListener('keydown', behind);
  });

  it('starts on the safe answer when the other one destroys something', async () => {
    const answer = askToConfirm({ title: 'Delete this space?', confirm: 'Delete', danger: true });
    expect(document.activeElement?.textContent).toBe('Cancel');
    submit();
    expect(await answer).toBe(true);
  });
});
