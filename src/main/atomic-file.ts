import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

/**
 * Replace a small file in one step, so a crash, power loss or full disk leaves
 * either the old content or the new content and never a truncated mix.
 */
export function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  // A dotfiles manager may have symlinked the file; replace what it points at.
  const target = fs.existsSync(filePath) ? fs.realpathSync(filePath) : filePath;
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(temporary, 'wx', mode);
    try {
      fs.writeFileSync(fd, content, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
