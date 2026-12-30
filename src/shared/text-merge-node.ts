import { Worker } from 'node:worker_threads';
import * as path from 'node:path';
import { merge3, needsMergeWorker, MergeLimitError, type MergeResult } from './text-merge';
import { startTiming } from './performance';

const MAX_WORKERS = 2;
let active = 0;
const waiting: Array<() => void> = [];

/** Merge long texts in a worker, so typing never waits for it. */
export async function merge3Async(base: string, ours: string, theirs: string): Promise<MergeResult> {
  if (!needsMergeWorker(base, ours, theirs)) return merge3(base, ours, theirs);
  if (base.length + ours.length + theirs.length > 8 * 1024 * 1024) throw new MergeLimitError();
  // A finished merge hands its slot to the next one.
  if (active >= MAX_WORKERS) await new Promise<void>(resolve => { waiting.push(resolve); });
  else active++;
  const end = startTiming('merge');
  try {
    return await new Promise<MergeResult>((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'text-merge-node-worker.js'), {
        workerData: { base, ours, theirs },
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
      });
      let settled = false;
      const finish = (error?: Error, result?: MergeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        // Do not release a slot until the worker is gone.
        void worker.terminate().then(() => {
          if (error) reject(error);
          else resolve(result!);
        }, reject);
      };
      const timeout = setTimeout(() => finish(new Error('merge_timeout: Both versions are unchanged.')), 10_000);
      worker.once('message', (message: { result?: MergeResult; error?: string }) => {
        if (message.error) finish(new Error(message.error));
        else if (message.result) finish(undefined, message.result);
        else finish(new Error('merge_worker_invalid_response'));
      });
      worker.once('error', error => finish(error));
      worker.once('exit', code => {
        if (!settled) finish(new Error(`merge_worker_exited:${code}`));
      });
    });
  } catch (error) {
    end(false);
    throw error;
  } finally {
    end();
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
