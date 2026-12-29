import type * as WorkerThreads from 'node:worker_threads';

export const startedWorkers: WorkerThreads.Worker[];
export function withRealWorkers(actual: unknown): Promise<typeof WorkerThreads>;
export function untilNoticed(change: () => void, expected: () => unknown): Promise<void>;
export function removeFolder(folder: string): void;
