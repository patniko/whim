import { afterEach, expect, it, vi } from 'vitest';

vi.mock('./storage', () => ({
  compactOldSegments: vi.fn(), getStorageGeneration: () => 1, withStorageGeneration: (_generation: number, run: () => unknown) => run(),
}));

import { compactOldSegments } from './storage';
import { startStorageMaintenance, stopStorageMaintenance } from './storage-maintenance';

afterEach(() => {
  stopStorageMaintenance();
  vi.useRealTimers();
});

it('tries again soon after it had to give way, and otherwise once a day', async () => {
  vi.useFakeTimers();
  vi.mocked(compactOldSegments)
    .mockResolvedValueOnce({ ran: false, reason: 'interrupted' })
    .mockResolvedValue({ ran: false, reason: 'nothing-to-compact' });
  startStorageMaintenance('workspace');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(compactOldSegments).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(compactOldSegments).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
  expect(compactOldSegments).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(compactOldSegments).toHaveBeenCalledTimes(3);
});
