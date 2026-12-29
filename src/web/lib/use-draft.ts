import { useState } from 'react';

/**
 * Text being written that is still there after its screen was closed or the
 * page reloaded. Its field gets `data-autosave`, so it never holds up a reload.
 */
export function useDraft(name: string): [string, (text: string) => void] {
  const key = `draft:${name}`;
  const [text, setText] = useState(() => sessionStorage.getItem(key) ?? '');
  return [text, (next) => {
    setText(next);
    if (next) sessionStorage.setItem(key, next);
    else sessionStorage.removeItem(key);
  }];
}
