import fs from 'fs';
import path from 'path';

/**
 * Report which files in a folder were written, a moment after the last change.
 *
 * On Windows, reading a file updates when it was last opened, and `fs.watch` calls that a change.
 * So the size and the time of writing decide.
 */
export function watchForWrites(dir: string, onWrite: (files: string[]) => void, settleMs = 200): fs.FSWatcher {
  const version = (file: string): string | undefined => {
    const stat = fs.statSync(path.join(dir, file), { throwIfNoEntry: false });
    return stat?.isFile() ? `${stat.size}:${stat.mtimeMs}` : undefined;
  };
  const known = new Map(fs.readdirSync(dir, { recursive: true, encoding: 'utf-8' }).map(file => [file, version(file)]));
  const reported = new Set<string>();
  let timer: NodeJS.Timeout | undefined;

  const watcher = fs.watch(dir, { recursive: true }, (_event, file) => {
    if (!file) return;
    reported.add(file);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const written = [...reported].filter(name => version(name) !== known.get(name));
      reported.clear();
      for (const name of written) known.set(name, version(name));
      if (written.length > 0) onWrite(written);
    }, settleMs);
  });
  watcher.on('close', () => clearTimeout(timer));
  return watcher;
}
