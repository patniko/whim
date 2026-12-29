import { useEffect, useRef } from 'react';

/** Open screens, bottom first. Each one has an entry in the browser's history. */
const screens: Array<{ back: () => void }> = [];
let entries = 0;
/** Steps back that this module takes itself, which are not the user's. */
let ownSteps = 0;

function matchHistory(): void {
  while (entries < screens.length) {
    window.history.pushState(null, '');
    entries++;
  }
  if (entries > screens.length) {
    ownSteps++;
    window.history.go(screens.length - entries);
    entries = screens.length;
  }
}

window.addEventListener('popstate', () => {
  if (ownSteps > 0) {
    ownSteps--;
    return;
  }
  if (entries === 0) return;
  entries--;
  screens[screens.length - 1]?.back();
});

/**
 * Makes the phone's Back button or gesture close this screen instead of
 * leaving whim. `back` closes it, or calls the returned function to stay.
 */
export function useBackButton(back: () => void): () => void {
  const latest = useRef(back);
  latest.current = back;
  useEffect(() => {
    const screen = { back: () => latest.current() };
    screens.push(screen);
    matchHistory();
    return () => {
      screens.splice(screens.indexOf(screen), 1);
      // Another screen may open in the same moment and use the entry.
      queueMicrotask(matchHistory);
    };
  }, []);
  return matchHistory;
}
