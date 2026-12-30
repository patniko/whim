import * as fs from 'fs/promises';
import * as path from 'path';
import type { SessionFsProvider } from '@microsoft/copilot-sdk';

/**
 * Where the runtime believes an ephemeral session keeps its history and state.
 * It only names the part of the file system held in memory; it is never created.
 */
export const EPHEMERAL_STATE_PATH = path.resolve('/', '.whim-ephemeral-session');

function failure(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** `null` marks a directory. */
interface MemoryEntry { content: Buffer | null; mtime: string; birthtime: string }

class MemoryFiles implements SessionFsProvider {
  private entries = new Map<string, MemoryEntry>();

  constructor() { this.put(EPHEMERAL_STATE_PATH, null); }

  async readFile(file: string): Promise<string> { return (await this.readFileBytes(file)).toString('utf8'); }

  async readFileBytes(file: string): Promise<Buffer> {
    const content = this.entries.get(path.resolve(file))?.content;
    if (!content) throw failure('ENOENT', `no such file, '${file}'`);
    return content;
  }

  async writeFile(file: string, content: string): Promise<void> { await this.writeFileBytes(file, Buffer.from(content)); }

  async writeFileBytes(file: string, content: Uint8Array): Promise<void> {
    await this.mkdir(path.dirname(file));
    this.put(path.resolve(file), Buffer.from(content));
  }

  async appendFile(file: string, content: string): Promise<void> {
    const existing = this.entries.get(path.resolve(file))?.content ?? Buffer.alloc(0);
    await this.writeFileBytes(file, Buffer.concat([existing, Buffer.from(content)]));
  }

  async exists(target: string): Promise<boolean> { return this.entries.has(path.resolve(target)); }

  async stat(target: string) {
    const entry = this.entries.get(path.resolve(target));
    if (!entry) throw failure('ENOENT', `no such file or directory, '${target}'`);
    const { content, mtime, birthtime } = entry;
    return { isFile: !!content, isDirectory: !content, size: content?.length ?? 0, mtime, birthtime };
  }

  async mkdir(directory: string): Promise<void> {
    const target = path.resolve(directory);
    if (this.entries.has(target) || target === path.dirname(target)) return;
    await this.mkdir(path.dirname(target));
    this.put(target, null);
  }

  async readdir(directory: string): Promise<string[]> {
    return (await this.readdirWithTypes(directory)).map(entry => entry.name);
  }

  async readdirWithTypes(directory: string) {
    const parent = path.resolve(directory);
    if (this.entries.get(parent)?.content !== null) throw failure('ENOENT', `no such directory, '${directory}'`);
    return [...this.entries]
      .filter(([key]) => key !== parent && path.dirname(key) === parent)
      .map(([key, entry]) => ({ name: path.basename(key), type: entry.content ? 'file' as const : 'directory' as const }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async rm(target: string, _recursive: boolean, force: boolean): Promise<void> {
    const removed = this.within(target);
    if (!removed.length && !force) throw failure('ENOENT', `no such file or directory, '${target}'`);
    for (const [key] of removed) this.entries.delete(key);
  }

  async rename(source: string, destination: string): Promise<void> {
    const moved = this.within(source);
    if (!moved.length) throw failure('ENOENT', `no such file or directory, '${source}'`);
    await this.mkdir(path.dirname(destination));
    for (const [key] of moved) this.entries.delete(key);
    for (const [key, entry] of moved) {
      this.entries.set(path.join(path.resolve(destination), path.relative(path.resolve(source), key)), entry);
    }
  }

  private put(key: string, content: Buffer | null): void {
    const mtime = new Date().toISOString();
    this.entries.set(key, { content, mtime, birthtime: this.entries.get(key)?.birthtime ?? mtime });
  }

  /** An entry and everything below it. */
  private within(target: string): Array<[string, MemoryEntry]> {
    const root = path.resolve(target);
    return [...this.entries].filter(([key]) => key === root || key.startsWith(root + path.sep));
  }
}

const disk: Required<Omit<SessionFsProvider, 'sqlite' | 'readFileRange'>> = {
  readFile: file => fs.readFile(file, 'utf8'),
  readFileBytes: file => fs.readFile(file),
  writeFile: async (file, content, mode) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, { mode });
  },
  writeFileBytes: async (file, content, mode) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, { mode });
  },
  appendFile: async (file, content, mode) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, content, { mode });
  },
  exists: target => fs.access(target).then(() => true, () => false),
  stat: async target => {
    const stat = await fs.stat(target);
    return {
      isFile: stat.isFile(), isDirectory: stat.isDirectory(), size: stat.size,
      mtime: stat.mtime.toISOString(), birthtime: stat.birthtime.toISOString(),
    };
  },
  mkdir: async (directory, recursive, mode) => { await fs.mkdir(directory, { recursive, mode }); },
  readdir: directory => fs.readdir(directory),
  readdirWithTypes: async directory => Promise.all((await fs.readdir(directory, { withFileTypes: true })).map(async entry => {
    const target = entry.isSymbolicLink() ? await fs.stat(path.join(directory, entry.name)).catch(() => entry) : entry;
    return { name: entry.name, type: target.isDirectory() ? 'directory' as const : 'file' as const };
  })),
  rm: (target, recursive, force) => fs.rm(target, { recursive, force }),
  rename: (source, destination) => fs.rename(source, destination),
};

/**
 * File system for a session that must leave no trace. The runtime sends every
 * file operation here, its own records and the agent's file tools alike: records
 * stay in memory, and the user's files are the real ones on disk.
 *
 * `check` is asked before a file of the user is touched, and throws to refuse.
 */
export function createEphemeralSessionFs(
  check?: (target: string, access: 'read' | 'write') => Promise<void>,
): SessionFsProvider {
  const memory = new MemoryFiles();
  const isRecord = (target: string) => {
    const resolved = path.resolve(target);
    return resolved === EPHEMERAL_STATE_PATH || resolved.startsWith(EPHEMERAL_STATE_PATH + path.sep);
  };
  const store = async (target: string, access: 'read' | 'write') => {
    if (isRecord(target)) return memory;
    await check?.(target, access);
    return disk;
  };
  return {
    readFile: async file => (await store(file, 'read')).readFile(file),
    readFileBytes: async file => (await store(file, 'read')).readFileBytes(file),
    writeFile: async (file, content, mode) => (await store(file, 'write')).writeFile(file, content, mode),
    writeFileBytes: async (file, content, mode) => (await store(file, 'write')).writeFileBytes(file, content, mode),
    appendFile: async (file, content, mode) => (await store(file, 'write')).appendFile(file, content, mode),
    exists: async target => (await store(target, 'read')).exists(target),
    stat: async target => (await store(target, 'read')).stat(target),
    mkdir: async (directory, recursive, mode) => (await store(directory, 'write')).mkdir(directory, recursive, mode),
    readdir: async directory => (await store(directory, 'read')).readdir(directory),
    readdirWithTypes: async directory => (await store(directory, 'read')).readdirWithTypes(directory),
    rm: async (target, recursive, force) => (await store(target, 'write')).rm(target, recursive, force),
    rename: async (source, destination) => {
      const files = await store(source, 'write');
      if (files !== await store(destination, 'write')) throw failure('EXDEV', `cannot move '${source}' to '${destination}'`);
      await files.rename(source, destination);
    },
  };
}
