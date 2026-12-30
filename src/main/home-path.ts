import * as os from 'os';
import * as path from 'path';

/** Expand a leading `~`. Outside a shell it is an ordinary character, so a path typed with one would name nothing. */
export function expandHome(value: string): string {
  return /^~(?=$|[\\/])/.test(value) ? path.join(os.homedir(), value.slice(1)) : value;
}
