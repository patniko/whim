import * as path from 'path';

/** Whether `target` is somewhere inside `folder`. Resolve links in both first if they could lead out of it. */
export function isPathInside(folder: string, target: string): boolean {
  const within = path.relative(folder, target);
  return within !== '' && within.split(path.sep)[0] !== '..' && !path.isAbsolute(within);
}
