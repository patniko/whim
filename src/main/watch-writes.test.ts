import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchForWrites } from './watch-writes';

let dir: string;
let notify: (event: string, file: string | null) => void;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-writes-'));
  fs.writeFileSync(path.join(dir, 'app.js'), 'one');
  vi.spyOn(fs, 'watch').mockImplementation(((_dir: string, _options: unknown, listener: typeof notify) => {
    notify = listener;
    return { on: () => {}, close: () => {} };
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('ignores files that were only read', () => {
  const onWrite = vi.fn();
  watchForWrites(dir, onWrite);
  notify('change', 'app.js');
  vi.advanceTimersByTime(500);
  expect(onWrite).not.toHaveBeenCalled();
});

it('reports a rebuild once, with every file that changed', () => {
  const onWrite = vi.fn();
  watchForWrites(dir, onWrite);
  fs.writeFileSync(path.join(dir, 'app.js'), 'three');
  notify('change', 'app.js');
  notify('change', 'app.js');
  vi.advanceTimersByTime(100);
  fs.writeFileSync(path.join(dir, 'chunk.js'), 'new');
  notify('rename', 'chunk.js');
  vi.advanceTimersByTime(500);
  expect(onWrite.mock.calls).toEqual([[['app.js', 'chunk.js']]]);

  fs.rmSync(path.join(dir, 'chunk.js'));
  notify('rename', 'chunk.js');
  notify('change', 'app.js');
  vi.advanceTimersByTime(500);
  expect(onWrite).toHaveBeenCalledTimes(2);
  expect(onWrite).toHaveBeenLastCalledWith(['chunk.js']);
});
