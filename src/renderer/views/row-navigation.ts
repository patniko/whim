/**
 * Moving through a list with the arrow keys.
 *
 * Every list marks its rows with `data-row`, and the control that opens a row
 * with `data-row-open`. Focus itself is the selection, so whatever the user
 * presses next goes to the row they can see is focused.
 */

function openControl(row: Element): HTMLElement | null {
  return row.matches('[data-row-open]') ? row as HTMLElement : row.querySelector<HTMLElement>('[data-row-open]');
}

/** The row that has focus, or that contains the button that does. */
export function focusedRow(list: HTMLElement): HTMLElement | null {
  const row = document.activeElement?.closest<HTMLElement>('[data-row]') ?? null;
  return row && list.contains(row) ? row : null;
}

/** Focus the row after or before the current one. False when there is none that way. */
export function focusNextRow(list: HTMLElement, step: 1 | -1): boolean {
  const rows = [...list.querySelectorAll('[data-row]')].filter(openControl);
  const current = focusedRow(list);
  const next = rows[current ? rows.indexOf(current) + step : step === 1 ? 0 : -1];
  if (!next) return false;
  openControl(next)!.focus();
  return true;
}
