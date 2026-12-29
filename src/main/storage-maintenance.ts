import { compactOldSegments, getStorageGeneration, withStorageGeneration } from './storage';
import { getLogRoot } from './workspace';

let timer: ReturnType<typeof setTimeout> | undefined;

export function stopStorageMaintenance(): void {
  clearTimeout(timer);
  timer = undefined;
}

export function startStorageMaintenance(workspace: string): void {
  const generation = getStorageGeneration();
  const schedule = (delay: number) => {
    stopStorageMaintenance();
    const current = timer = setTimeout(async () => {
      let interrupted = false;
      try {
        const result = await withStorageGeneration(generation, () => compactOldSegments(getLogRoot(workspace)));
        interrupted = result.reason === 'interrupted';
      } catch (error) {
        console.error('[maintenance] Compaction failed; source data retained:', error);
      }
      // Any use of whim interrupts it, so a busy moment must not cost a whole day.
      if (timer === current) schedule(interrupted ? 10 * 60_000 : 24 * 60 * 60_000);
    }, delay);
    timer.unref();
  };
  schedule(30_000);
}
