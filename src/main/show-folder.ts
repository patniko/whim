import { shell } from 'electron';
import { promises as fs } from 'fs';
import * as path from 'path';

/** Show a folder in Finder or Explorer. */
export async function showFolder(folder: string): Promise<{ error?: string }> {
  const exists = await fs.stat(folder).then(stat => stat.isDirectory(), () => false);
  if (!exists) return { error: `The folder ${folder} no longer exists.` };
  // An app on a Mac is a folder too, and opening that would start it.
  const problem = path.extname(folder).toLowerCase() === '.app' ? 'It is an app.' : await shell.openPath(folder);
  return problem ? { error: `whim couldn't open ${folder}. ${problem}` } : {};
}
