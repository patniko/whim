/**
 * Loads something again, but never twice at the same time. Asking while a load
 * is under way makes one more follow it, because that one may have started too
 * early to include what changed.
 */
export function coalesce(load: () => Promise<void>): () => Promise<void> {
  let again = false;
  let running: Promise<void> | null = null;
  return () => {
    again = true;
    running ??= (async () => {
      while (again) {
        again = false;
        await load();
      }
    })().finally(() => { running = null; });
    return running;
  };
}
