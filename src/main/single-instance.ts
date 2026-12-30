import { app } from 'electron';

// Two copies would write to the same settings and workspace. The one that is
// already running hears about this one and shows its window instead. This runs
// on import, so that it comes before anything that reads those files.
if (!app.requestSingleInstanceLock()) {
  console.log('[main] whim is already running. Quit it before you start another copy.');
  app.exit(0);
}
