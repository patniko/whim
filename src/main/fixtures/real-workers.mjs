import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, vi } from 'vitest';
import { build } from 'esbuild';

/** Every worker a test has started, the latest last. */
export const startedWorkers = [];

/**
 * Lets a test run whim's own worker threads, bundled from the current sources:
 *
 *   vi.mock('worker_threads', async original =>
 *     (await import('./fixtures/real-workers.mjs')).withRealWorkers(await original()));
 */
export async function withRealWorkers(actual) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-workers-'));
  afterAll(() => removeFolder(directory));
  // Packages stay external so that tests use the installed native binding.
  fs.symlinkSync(path.resolve('node_modules'), path.join(directory, 'node_modules'), 'junction');
  await build({
    entryPoints: ['src/main/storage-worker.ts', 'src/shared/text-merge-node-worker.ts'],
    outdir: directory, entryNames: '[name]', bundle: true, packages: 'external', platform: 'node', format: 'cjs',
    plugins: [{
      name: 'no-electron-in-workers',
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'no-electron' }));
        builder.onLoad({ filter: /.*/, namespace: 'no-electron' }, () => ({
          contents: 'throw new Error("Electron must not load in a worker"); module.exports = {};',
        }));
      },
    }],
  });
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(file, options) {
        super(path.join(directory, path.basename(String(file))), options);
        startedWorkers.push(this);
      }
    },
  };
}

/** The system can miss a change made just after it began to watch a folder, so make it again until whim notices. */
export async function untilNoticed(change, expected) {
  await vi.waitFor(async () => {
    try { await expected(); }
    catch (error) { change(); throw error; }
  }, { timeout: 20_000, interval: 500 });
}

/** Windows can hold on to files for a moment after they were closed. */
export function removeFolder(folder) {
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10 });
}
