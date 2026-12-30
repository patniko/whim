import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildSync } from 'esbuild';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { merge3Async } from './text-merge-node';
import { merge3 } from './text-merge';

const fixture = vi.hoisted(() => ({ worker: '' }));
vi.mock('node:worker_threads', async importOriginal => {
  const original = await importOriginal<typeof import('node:worker_threads')>();
  return {
    Worker: class extends original.Worker {
      constructor(filename: string, options: import('node:worker_threads').WorkerOptions) {
        expect(path.basename(filename)).toBe('text-merge-node-worker.js');
        super(fixture.worker, options);
      }
    },
  };
});

let directory: string;
beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-merge-worker-'));
  fixture.worker = path.join(directory, 'worker.cjs');
  buildSync({
    entryPoints: [path.resolve('src/shared/text-merge-node-worker.ts')],
    outfile: fixture.worker, bundle: true, platform: 'node', format: 'cjs',
  });
});
afterAll(() => {
  fs.unlinkSync(fixture.worker);
  fs.rmdirSync(directory);
});

const base = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n');
const ours = base.replace('line 10\n', 'local\n');
const theirs = base.replace('line 3900\n', 'remote\n');
/** Lines without anything in common are too much work to merge. */
const text = (prefix: string) => Array.from({ length: 6000 }, (_, i) => `${prefix}${i}`).join('\n');

describe('real Node merge workers', () => {
  it('returns the exact merge while the main event loop keeps ticking', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      const result = await merge3Async(base, ours, theirs);
      expect(result).toEqual(merge3(base, ours, theirs));
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
    }
  });

  it('finishes every merge when more are asked for than there are workers, also after one fails', async () => {
    const merges = Array.from({ length: 5 }, (_, i) => merge3Async(base, ours, theirs.replace('remote', `remote ${i}`)));
    const failing = merge3Async(text('a'), text('b'), text('c'));
    const last = merge3Async(base, ours, theirs);
    await expect(failing).rejects.toThrow('merge_resource_limit');
    expect((await Promise.all(merges)).map(({ merged }) => /remote \d/.exec(merged)?.[0])).toEqual([0, 1, 2, 3, 4].map(i => `remote ${i}`));
    expect((await last).merged).toContain('remote\n');
  });

});
