import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { execFileSync } from 'child_process';

vi.mock('worker_threads', async original =>
  (await import('./fixtures/real-workers.mjs')).withRealWorkers(await original()));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, shell: {}, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('./window-manager', () => ({ openFileInNewWindow: vi.fn(), isWorkspaceMdFile: () => true }));
vi.mock('./notify', () => ({ notifyAllWindows: vi.fn() }));
const config = vi.hoisted(() => ({ workspace: '', sessions: {} }));
vi.mock('./config', () => ({ getConfigValue: (key: keyof typeof config) => config[key] }));

import { removeFolder } from './fixtures/real-workers.mjs';
import { CANVASES_DIR } from './canvas/artifact-store';
import { stopAllWatchers } from './canvas-watcher';
import { registerCanvasHandlers } from './ipc/canvas-handlers';
import { callRegisteredHandler } from './ipc/registry';
import { notifyAllWindows } from './notify';
import { completeSpace } from './services/space-status';
import {
  closeDatabase, compactOldSegments, createSpace, initDatabase, isInitialized, listSpaces, prepareSpaceFolder, syncCanvasContent,
} from './storage';
import {
  createSpaceFolder,
  initWorkspace,
  readCanvas,
  initSpaceCanvas,
  ensureSpaceCanvas,
  saveAttachment,
  getMimeType,
  getWhimDir,
  getLogRoot,
  getDbPath,
  moveSpaceFolder,
  newSpaceFolder,
  resolveFileInDir,
  resolvePagePath,
  resolveSpaceFolder,
  deleteSpaceFolder,
  getGitSyncStatus,
  parseRepoNameFromRemote,
  getDefaultProfileName,
  invalidateProfileNameCache,
  createPage,
  readPage,
  listPages,
  canStartHistory,
  commitNow,
  getDocumentHistory,
  gitFetchOrigin,
  gitPull,
  gitPush,
  startHistory,
} from './workspace';
import type { Space } from '../shared/types';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-test-'));
});

afterEach(async () => {
  stopAllWatchers();
  if (isInitialized()) await closeDatabase();
  removeFolder(tmpDir);
}, 30_000);

const put = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(tmpDir, file)), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, file), content);
};
/** Every file below a folder, by relative path. */
const contentsOf = (folder: string): Record<string, string> => Object.fromEntries(
  (fs.readdirSync(path.join(tmpDir, folder), { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name))
    .map(file => [path.relative(path.join(tmpDir, folder), file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')]));

// ── Path helpers ────────────────────────────────────────

describe('getWhimDir', () => {
  it('returns .whim dir inside workspace root', () => {
    expect(getWhimDir('/workspace')).toBe(path.join('/workspace', '.whim'));
  });
});

describe('getLogRoot', () => {
  it('returns the events/ tree root inside .whim', () => {
    expect(getLogRoot('/workspace')).toBe(path.join('/workspace', '.whim', 'events'));
  });
});

describe('getDbPath', () => {
  it('returns spaces.db inside .whim', () => {
    expect(getDbPath('/workspace')).toBe(path.join('/workspace', '.whim', 'spaces.db'));
  });
});

// ── Naming folders ──────────────────────────────────────

describe('newSpaceFolder', () => {
  const id = 'abcd1234-ef56-7890-abcd-1234ef567890';
  const suffix = 'abcd1234ef56';

  it.each([
    ['Hello World', 'hello-world'],
    ['  Fix bug #42 @ the "door"! ', 'fix-bug-42-the-door'],
    ['a'.repeat(80), 'a'.repeat(60)],
    ['CON', 'space-con'],
    ['nul device', 'space-nul-device'],
  ])('names %j after its title', (title, slug) => {
    expect(newSpaceFolder(tmpDir, id, title)).toBe(`${slug}-${suffix}`);
  });

  it('falls back to the id alone for a title without Latin letters or digits', () => {
    expect(newSpaceFolder(tmpDir, id, '買い物リスト')).toBe(suffix);
    expect(newSpaceFolder(tmpDir, id, '')).toBe(suffix);
  });

  it.each(['', '.whim/archive'])('never reuses a folder that exists in %j, or that another space has', parent => {
    const name = newSpaceFolder(tmpDir, id, 'Same title');
    put(path.join(parent, name, 'canvas.md'), 'Taken');
    const other = newSpaceFolder(tmpDir, id, 'Same title');
    expect(other).not.toBe(name);
    expect(newSpaceFolder(tmpDir, id, 'Another', taken => taken.startsWith('another-'))).not.toBe(`another-${suffix}`);
    expect(createSpaceFolder(tmpDir, id, 'Same title')).toBe(other);
    expect(fs.existsSync(path.join(tmpDir, other))).toBe(true);
  });
});

// ── initWorkspace ───────────────────────────────────────

describe('initWorkspace', () => {
  it('creates .whim/ directory', () => {
    initWorkspace(tmpDir);
    expect(fs.existsSync(path.join(tmpDir, '.whim'))).toBe(true);
  });

  it('creates .gitignore with required entries when none exists', () => {
    initWorkspace(tmpDir);
    const content = fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf-8');
    expect(content).toContain('.whim/*.db');
    expect(content).toContain('.whim/*.db-journal');
    expect(content).toContain('.whim/*.db-wal');
    expect(content).toContain('.whim/*.db-shm');
    expect(content).toContain('*/attachments/');
    expect(content).toContain('*/uploads/');
    expect(content).toContain('*/.workspace/');
  });

  it('appends missing entries to existing .gitignore', () => {
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), '# existing\nnode_modules/\n.whim/*.db\n');
    initWorkspace(tmpDir);
    const content = fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf-8');
    // Existing entry should not be duplicated
    expect(content.match(/\.whim\/\*\.db\n/g)?.length).toBe(1);
    // Missing entries should be added
    expect(content).toContain('.whim/*.db-journal');
    expect(content).toContain('*/attachments/');
    expect(content).toContain('*/uploads/');
  });

  it('leaves canvas reports tracked, since whim auto-commits and syncs the workspace', () => {
    // A report's whole value is being openable days later, including on
    // another machine. If the ignore rules swallowed it, the space would sync
    // with its chip pointing at a file that is not there.
    initWorkspace(tmpDir);
    execFileSync('git', ['init', '-q'], { cwd: tmpDir });

    const reportPath = path.join('my-space-ab12', CANVASES_DIR, 'questions', 'index.html');
    fs.mkdirSync(path.dirname(path.join(tmpDir, reportPath)), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, reportPath), '<h1>report</h1>');

    let ignored = false;
    try {
      execFileSync('git', ['check-ignore', '-q', reportPath], { cwd: tmpDir });
      ignored = true;
    } catch { /* non-zero exit means the path is tracked */ }

    expect(ignored).toBe(false);
  });

  it('is idempotent: does not duplicate entries on second call', () => {
    initWorkspace(tmpDir);
    const content = fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf-8');
    initWorkspace(tmpDir);
    expect(fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf-8')).toBe(content);
  });
});

describe('workspace auto-commit staging', () => {
  function git(args: string[]): string {
    return execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  }

  function initGit(): void {
    initWorkspace(tmpDir);
    git(['init', '-q']);
    git(['config', 'user.name', 'Storage fixture']);
    git(['config', 'user.email', 'storage-fixture@example.invalid']);
    git(['config', 'commit.gpgsign', 'false']);
  }

  function write(file: string, content: string): void {
    const target = path.join(tmpDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }

  function oversized(file: string): void {
    const target = path.join(tmpDir, file);
    if (!fs.existsSync(target)) write(file, '');
    fs.truncateSync(target, 50 * 1024 * 1024 + 1);
  }

  it('stages an inventory above 1 MiB while preserving Git ignores, deletions, and artifact exclusions', async () => {
    initGit();
    write('tracked.txt', 'tracked despite later ignore\n');
    write('[large].bin', 'original small content\n');
    git(['add', '-A']);
    // Committed but not on disk, so Git lists every one of them as changed without us writing 8,000 files.
    const names = Array.from({ length: 8000 }, (_, i) => `file-${String(i).padStart(4, '0')}-${'x'.repeat(121)}.md`);
    const blob = git(['hash-object', '-w', 'tracked.txt']).trim();
    execFileSync('git', ['update-index', '--index-info'], { cwd: tmpDir, input: names.map(name => `100644 ${blob}\t${name}\n`).join('') });
    git(['commit', '-q', '-m', 'fixture baseline', '--no-verify']);
    expect(Buffer.byteLength(git(['ls-files', '-z', '--modified', '--', 'file-*']))).toBe(1_080_000);

    write(names[0], 'changed\n');
    fs.appendFileSync(path.join(tmpDir, '.gitignore'), '\ntracked.txt\nignored.txt\n');
    write('tracked.txt', 'tracked modification\n');
    write('ignored.txt', 'must remain ignored\n');
    const unusual = process.platform === 'win32' ? 'name [literal].txt' : 'name [literal]\n.txt';
    write(unusual, 'literal path\n');
    const report = `space/${CANVASES_DIR}/report/index.html`;
    const largeReport = `space/${CANVASES_DIR}/large/index.html`;
    write(report, '<h1>Tracked report</h1>\n');
    for (const ignored of ['space/uploads/file.bin', 'space/attachments/file.bin', '.whim/local.db']) write(ignored, 'local only\n');
    write('[large].bin', 'already staged small content\n');
    git(['--literal-pathspecs', 'add', '--', '[large].bin']);
    oversized('[large].bin');
    oversized('untracked [large].bin');
    oversized(largeReport);

    await commitNow(tmpDir);
    expect(git(['show', `HEAD:${names[0]}`])).toBe('changed\n');
    expect(git(['show', 'HEAD:tracked.txt'])).toBe('tracked modification\n');
    expect(git(['show', `HEAD:${unusual}`])).toBe('literal path\n');
    expect(git(['show', `HEAD:${report}`])).toBe('<h1>Tracked report</h1>\n');
    expect(git(['show', 'HEAD:[large].bin'])).toBe('original small content\n');
    const tracked = new Set(git(['ls-files', '-z']).split('\0'));
    for (const excluded of [
      names[1], 'ignored.txt', 'untracked [large].bin', largeReport,
      'space/uploads/file.bin', 'space/attachments/file.bin', '.whim/local.db',
    ]) expect(tracked.has(excluded)).toBe(false);
    expect(git(['diff', '--cached', '--name-only'])).toBe('');
    expect(git(['rev-list', '--count', 'HEAD']).trim()).toBe('2');
  });

  it('unstages oversized files on an unborn branch and keeps their literal siblings', async () => {
    initGit();
    write('[large].bin', 'staged while small\n');
    git(['add', '-A']);
    oversized('[large].bin');
    write('l.bin', 'not matched by the exclusion\n');
    await commitNow(tmpDir);
    expect(git(['ls-files', '-z']).split('\0')).not.toContain('[large].bin');
    expect(git(['show', 'HEAD:l.bin'])).toBe('not matched by the exclusion\n');
  });

  it.each(['.whim/', '.whim/events/'])('commits the rest when the user ignores %s', async ignored => {
    initGit();
    fs.appendFileSync(path.join(tmpDir, '.gitignore'), `${ignored}\n`);
    write('.whim/events/2026-01/events-001.jsonl', '{}\n');
    write('.whim/db.fingerprint.json', '{}');
    write('capture.md', '# Pending\n');
    await commitNow(tmpDir);
    expect(git(['ls-files']).split('\n')).toContain('capture.md');
    expect(git(['ls-files', '.whim/events', '.whim/db.fingerprint.json'])).toBe('');
  });

  it('leaves out files that are still being saved', async () => {
    initGit();
    for (const file of ['canvas.md', '.whim-save-1', '.canvas.md.1.tmp', 'index.html.tmp-1-2']) write(`space/${file}`, 'text\n');
    await commitNow(tmpDir);
    expect(git(['ls-files', 'space'])).toBe('space/canvas.md\n');
  });

  it('commits although a space moves to the archive meanwhile', async () => {
    initGit();
    write('a.md', 'first\n');
    write('space/canvas.md', '# Space\n');
    // Git runs this for a.md, after it listed the files and before it reads the space.
    write('.git/move.js', `const fs = require('fs');
      if (fs.existsSync('space')) {
        fs.mkdirSync('.whim/archive', { recursive: true });
        fs.renameSync('space', '.whim/archive/space');
      }
      process.stdin.pipe(process.stdout);`);
    write('.git/info/attributes', 'a.md filter=move\n');
    git(['config', 'filter.move.clean', `"${process.execPath.split(path.sep).join('/')}" .git/move.js`]);
    await commitNow(tmpDir);
    expect(git(['ls-files', 'space', '.whim/archive'])).toBe('.whim/archive/space/canvas.md\n');
  });

  it('reports a staging failure rather than treating it as an empty commit', async () => {
    initGit();
    write('capture.md', '# Pending\n');
    const lock = path.join(tmpDir, '.git', 'index.lock');
    fs.writeFileSync(lock, 'fixture lock\n');
    await expect(commitNow(tmpDir)).rejects.toThrow('Another program is using Git');
    fs.unlinkSync(lock);
    await commitNow(tmpDir);
    expect(git(['show', 'HEAD:capture.md'])).toBe('# Pending\n');
  });
});

describe('syncing with another computer', { timeout: 60_000 }, () => {
  const FINGERPRINT = '.whim/db.fingerprint.json';
  let here: string;
  let there: string;
  /** Two spaces that both computers have. */
  let plan: Space;
  let notes: Space;

  const git = (folder: string, ...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: 'pipe' });
  const clone = (folder: string) => {
    // Some people only allow fast-forward merges by default.
    const settings = ['core.autocrlf=false', 'user.name=Test', 'user.email=test@example.com', 'merge.ff=only', 'commit.gpgsign=false'];
    git(tmpDir, 'clone', '--quiet', ...settings.flatMap(setting => ['-c', setting]), 'remote.git', folder);
    return path.join(tmpDir, folder);
  };
  /** Continue on one of the two computers. */
  const use = async (workspace: string) => {
    stopAllWatchers();
    if (isInitialized()) await closeDatabase();
    config.workspace = workspace;
    initWorkspace(workspace);
    await initDatabase(getDbPath(workspace), getLogRoot(workspace));
    await syncCanvasContent(workspace);
  };
  const capture = async (title: string) => {
    const space = await createSpace({ body: `# ${title}\n\nFirst\n\nSecond` });
    await prepareSpaceFolder(config.workspace, space.id);
    return space;
  };
  const canvasOf = (space: Space) => path.join(resolveSpaceFolder(config.workspace, space.folder!), 'canvas.md');
  const textOf = (space: Space) => fs.readFileSync(canvasOf(space), 'utf8');
  const edit = (space: Space, from: string, to: string) => fs.writeFileSync(canvasOf(space), textOf(space).replace(from, to));
  const spaces = async () => (await listSpaces()).map(({ description, status }) => `${description}: ${status}`).sort();

  beforeEach(async () => {
    registerCanvasHandlers();
    git(tmpDir, 'init', '--quiet', '--bare', '--initial-branch=main', 'remote.git');
    here = clone('here');
    await use(here);
    [plan, notes] = [await capture('Plan'), await capture('Notes')];
    expect(await gitPush(here)).toEqual({ ok: true });
    there = clone('there');
  });

  it('combines what was done on both', async () => {
    await use(there);
    saveAttachment(there, path.dirname(canvasOf(plan)), 'photo.png', Buffer.from('photo'));
    await completeSpace(plan, {});
    await capture('Made there');
    edit(notes, 'First', 'First, there');
    expect(await gitPush(there)).toEqual({ ok: true });
    expect(git(there, 'ls-files')).not.toContain('photo.png');

    await use(here);
    await capture('Made here');
    edit(notes, 'Second', 'Second, here');
    expect(await gitPush(here)).toEqual({ error: 'The remote has new changes. Pull first, then push.' });
    expect(await gitPull(here)).toEqual({ ok: true });
    expect(await spaces()).toEqual(['Made here: captured', 'Made there: captured', 'Notes: captured', 'Plan: done']);
    expect(textOf(notes)).toBe('# Notes\n\nFirst, there\n\nSecond, here\n');
    expect(path.relative(here, canvasOf(plan))).toBe(path.join('.whim', 'archive', plan.folder!, 'canvas.md'));
    expect(git(here, 'status', '--porcelain')).toBe('');
    expect(await gitPush(here)).toEqual({ ok: true });

    await use(there);
    expect(await gitPull(there)).toEqual({ ok: true });
    expect(await spaces()).toEqual(['Made here: captured', 'Made there: captured', 'Notes: captured', 'Plan: done']);
    expect(await getGitSyncStatus(there)).toEqual({ available: true, branch: 'main', ahead: 0, behind: 0 });
  });

  it('changes nothing when the same text was changed on both', async () => {
    await use(there);
    edit(plan, 'First', 'There');
    await gitPush(there);
    await use(here);
    edit(plan, 'First', 'Here');
    expect(await gitPull(here)).toEqual({ error: expect.any(String), conflict: true });
    expect(textOf(plan)).toBe('# Plan\n\nHere\n\nSecond\n');
    expect(git(here, 'status', '--porcelain')).toBe('');
    await capture('Still works');
    await commitNow(here);
  });

  it.each([
    ['both', true, true],
    ['only this one', true, false],
    ['only the other one', false, true],
  ])('keeps the whole history when %s folded old entries away', async (_who, foldHere, foldThere) => {
    const fold = async () => expect(await compactOldSegments(getLogRoot(config.workspace), { now: new Date(Date.now() + 90 * 86_400_000) }))
      .toMatchObject({ ran: true });
    const all = ['Made here: captured', 'Made there: captured', 'Notes: captured', 'Plan: done'];
    await use(there);
    await capture('Made there');
    if (foldThere) await fold();
    expect(await gitPush(there)).toEqual({ ok: true });
    await use(here);
    await completeSpace(plan, {});
    await capture('Made here');
    if (foldHere) await fold();
    expect(await gitPull(here)).toEqual({ ok: true });
    expect(await spaces()).toEqual(all);
    expect(await gitPush(here)).toEqual({ ok: true });

    // Neither the other computer nor a new cache needs anything but the log.
    await use(there);
    expect(await gitPull(there)).toEqual({ ok: true });
    expect(await spaces()).toEqual(all);
    await closeDatabase();
    for (const file of [getDbPath(there), path.join(there, FINGERPRINT)]) fs.rmSync(file, { force: true });
    await use(there);
    expect(await spaces()).toEqual(all);
  });

  it('updates a canvas that is open, and never blocks storage', async () => {
    await use(there);
    edit(plan, 'First', 'First, there');
    await gitPush(there);
    await use(here);
    const { content } = await callRegisteredHandler('canvas:read', [plan.id]) as { content: string };
    vi.mocked(notifyAllWindows).mockClear();
    expect(await gitPull(here)).toEqual({ ok: true });
    expect(notifyAllWindows).toHaveBeenCalledWith('canvas:content-updated', { spaceId: plan.id, content: textOf(plan) });

    // Typed before the update arrived.
    expect(await callRegisteredHandler('canvas:write', [plan.id, content.replace('Second', 'Second, here'), content]))
      .toEqual({ success: true, content: '# Plan\n\nFirst, there\n\nSecond, here\n' });
    await closeDatabase();
  });

  it('stops committing the fingerprint of the cache, which made every pull a conflict', async () => {
    const commitLikeBefore = (folder: string) => {
      git(folder, 'add', '--force', FINGERPRINT);
      git(folder, 'commit', '--quiet', '-m', 'older version');
    };
    await closeDatabase();
    commitLikeBefore(here);
    git(here, 'push', '--quiet', 'origin', 'main');
    git(there, 'pull', '--quiet');
    fs.writeFileSync(path.join(there, FINGERPRINT), '{"from":"there"}');
    commitLikeBefore(there);
    git(there, 'push', '--quiet', 'origin', 'main');

    await use(here);
    await capture('Made here');
    expect(await gitPull(here)).toEqual({ ok: true });
    expect(git(here, 'ls-files', FINGERPRINT)).toBe('');
    expect(await gitPush(here)).toEqual({ ok: true });
    await closeDatabase();
    expect(fs.readFileSync(path.join(here, FINGERPRINT), 'utf8')).not.toContain('there');

    await use(there);
    expect(await gitPull(there)).toEqual({ ok: true });
    expect(await spaces()).toContain('Made here: captured');
    await closeDatabase();
    expect(fs.existsSync(path.join(there, FINGERPRINT))).toBe(true);
  });

  it('waits while a merge is unfinished, and says so', async () => {
    git(here, 'checkout', '--quiet', '-b', 'other');
    edit(plan, 'First', 'Other');
    git(here, 'commit', '--quiet', '-am', 'other');
    git(here, 'checkout', '--quiet', 'main');
    edit(plan, 'First', 'Main');
    git(here, 'commit', '--quiet', '-am', 'main');
    expect(() => git(here, 'merge', '--no-ff', 'other')).toThrow();

    await expect(commitNow(here)).rejects.toThrow('unfinished');
    expect(await getGitSyncStatus(here)).toMatchObject({ problem: expect.stringContaining('unfinished') });
    git(here, 'merge', '--abort');
    await commitNow(here);
    expect(await getGitSyncStatus(here)).not.toHaveProperty('problem');
  });

  it('says when the remote can not be reached', async () => {
    fs.renameSync(path.join(tmpDir, 'remote.git'), path.join(tmpDir, 'gone.git'));
    const unreachable = "Git couldn't reach the remote. Check your connection and try again.";
    expect(await gitPull(here)).toEqual({ error: unreachable });
    expect(await gitPush(here)).toEqual({ error: unreachable });
    await expect(gitFetchOrigin(here)).rejects.toThrow();
    expect(await getGitSyncStatus(here)).toMatchObject({ available: true, problem: unreachable });
    fs.renameSync(path.join(tmpDir, 'gone.git'), path.join(tmpDir, 'remote.git'));
    await gitFetchOrigin(here);
    expect(await getGitSyncStatus(here)).not.toHaveProperty('problem');
  });
});

// ── readCanvas ──────────────────────────────────────────

describe('readCanvas', () => {
  const folder = 'test-folder';

  it('returns empty string for missing canvas', () => {
    expect(readCanvas(tmpDir, 'nonexistent')).toBe('');
  });

  it('does not shadow an archived canvas when ensuring it before a read', () => {
    put(`.whim/archive/${folder}/canvas.md`, '# Archived notes');
    ensureSpaceCanvas(tmpDir, folder, 'stale database body');

    expect(fs.existsSync(path.join(tmpDir, folder))).toBe(false);
    expect(readCanvas(tmpDir, folder)).toBe('# Archived notes');
  });

  it('finds an archived canvas although a sync left ignored uploads behind', () => {
    put(`.whim/archive/${folder}/canvas.md`, '# Archived notes');
    put(`${folder}/uploads/photo.png`, 'pixels');
    expect(readCanvas(tmpDir, folder)).toBe('# Archived notes');
  });
});

// ── initSpaceCanvas ────────────────────────────────────

describe('initSpaceCanvas', () => {
  const id = 'abcd-1234';

  it('seeds canvas with body content', () => {
    const folder = initSpaceCanvas(tmpDir, id, 'My Task', 'Initial body text');
    const content = readCanvas(tmpDir, folder);
    expect(content).toBe('Initial body text\n');
  });

  it('handles null body gracefully', () => {
    const folder = initSpaceCanvas(tmpDir, id, 'My Task', null);
    const content = readCanvas(tmpDir, folder);
    expect(content).toBe('');
  });

  it('handles empty string body gracefully', () => {
    const folder = initSpaceCanvas(tmpDir, id, 'My Task', '');
    const content = readCanvas(tmpDir, folder);
    expect(content).toBe('');
  });

  it('handles whitespace-only body gracefully', () => {
    const folder = initSpaceCanvas(tmpDir, id, 'My Task', '   \n  ');
    const content = readCanvas(tmpDir, folder);
    expect(content).toBe('');
  });
});

// ── child pages ──────────────────────────────────────────

describe('child pages', () => {
  it('creates a page seeded with an H1 title while keeping the slug as identifier', () => {
    const folder = createSpaceFolder(tmpDir, 'abcd-1234', 'My Task');
    const result = createPage(tmpDir, folder, 'Project Notes');

    expect(result).toEqual({ page: 'project-notes' });
    expect(readPage(tmpDir, folder, 'project-notes')).toEqual({ content: '# Project Notes\n' });
  });

  it('opens every page it lists, however the file is named', () => {
    for (const name of ['notes', 'API Design', '買い物', '100% done', 'Q3_plan']) put(`space/${name}.md`, name);
    put('space/canvas.md', '');
    const pages = listPages(tmpDir, 'space');
    expect(pages).toHaveLength(5);
    for (const page of pages) expect(readPage(tmpDir, 'space', page)).toEqual({ content: page });
  });

  it('keeps page names inside the space folder', () => {
    put('secret.md', 'classified');
    put('space/canvas.md', '');
    for (const name of ['../secret', '..\\secret', path.join(tmpDir, 'secret')]) {
      const page = resolvePagePath(tmpDir, 'space', name);
      if ('path' in page) expect(path.dirname(page.path)).toBe(path.join(tmpDir, 'space'));
    }
  });
});

// ── saveAttachment ──────────────────────────────────────

describe('saveAttachment', () => {
  const folder = 'test-space';

  beforeEach(() => {
    fs.mkdirSync(path.join(tmpDir, folder), { recursive: true });
  });

  it('saves file to uploads directory', () => {
    const data = Buffer.from('hello world');
    const result = saveAttachment(tmpDir, path.join(tmpDir, folder), 'test.txt', data);
    expect(result.success).toBe(true);
    expect(result.filename).toBe('test.txt');
    expect(result.relativePath).toBe('uploads/test.txt');
    const saved = fs.readFileSync(path.join(tmpDir, folder, 'uploads', 'test.txt'));
    expect(saved.toString()).toBe('hello world');
  });

  it('sanitizes filename: strips path separators', () => {
    const data = Buffer.from('x');
    const result = saveAttachment(tmpDir, path.join(tmpDir, folder), 'some/path\\file.txt', data);
    expect(result.success).toBe(true);
    expect(result.filename).not.toMatch(/[/\\]/);
  });

  it('sanitizes filename: removes leading dots', () => {
    const data = Buffer.from('x');
    const result = saveAttachment(tmpDir, path.join(tmpDir, folder), '..hidden.txt', data);
    expect(result.success).toBe(true);
    expect(result.filename).not.toMatch(/^\./);
  });

  it('sanitizes filename: guards Windows reserved names', () => {
    const data = Buffer.from('x');
    const result = saveAttachment(tmpDir, path.join(tmpDir, folder), 'CON.txt', data);
    expect(result.success).toBe(true);
    expect(result.filename).toBe('_CON.txt');
  });

  it('sanitizes filename: truncates long names to 200 chars', () => {
    const longName = 'a'.repeat(250) + '.txt';
    const data = Buffer.from('x');
    const result = saveAttachment(tmpDir, path.join(tmpDir, folder), longName, data);
    expect(result.success).toBe(true);
    expect(result.filename!.length).toBeLessThanOrEqual(200);
    expect(result.filename).toMatch(/\.txt$/);
  });

  it('deduplicates filenames with numeric suffix', () => {
    const data = Buffer.from('x');
    saveAttachment(tmpDir, path.join(tmpDir, folder), 'dup.txt', data);
    const result2 = saveAttachment(tmpDir, path.join(tmpDir, folder), 'dup.txt', data);
    expect(result2.success).toBe(true);
    expect(result2.filename).toBe('dup (1).txt');
    const result3 = saveAttachment(tmpDir, path.join(tmpDir, folder), 'dup.txt', data);
    expect(result3.filename).toBe('dup (2).txt');
  });

  it('prevents path traversal', () => {
    const data = Buffer.from('x');
    const result = saveAttachment(tmpDir, path.join(tmpDir, folder), '../../etc/passwd', data);
    expect(result.success).toBe(true);
    // File should end up inside the space folder, not outside
    const filePath = path.join(tmpDir, folder, 'uploads', result.filename!);
    const resolved = path.resolve(filePath);
    expect(resolved.startsWith(path.resolve(path.join(tmpDir, folder)))).toBe(true);
  });
});

// ── resolveFileInDir ────────────────────────────────────

describe('resolveFileInDir', () => {
  const root = () => path.join(tmpDir, 'space');

  it.each(['photo.png', 'my photo.png', '100% done.png', 'a%20b.png'])('finds %s as written and as a link writes it', name => {
    put(`space/uploads/${name}`, 'data');
    const file = path.join(root(), 'uploads', name);
    expect(resolveFileInDir(root(), `uploads/${name}`)).toBe(file);
    expect(resolveFileInDir(root(), `uploads/${encodeURIComponent(name)}`)).toBe(file);
  });

  it('refuses anything missing or outside, also when it only shares the name as a prefix', () => {
    put('space/canvas.md', '');
    put('space-private/secret.txt', 'classified');
    for (const file of ['missing.txt', '../space-private/secret.txt', '%2e%2e/space-private/secret.txt', '../../etc/passwd']) {
      expect(resolveFileInDir(root(), file)).toBeNull();
    }
  });

  it('refuses a symlink that leads out of the folder', () => {
    put('space/canvas.md', '');
    put('outside/secret.txt', 'classified');
    fs.symlinkSync(path.join(tmpDir, 'outside', 'secret.txt'), path.join(root(), 'link.txt'));
    expect(resolveFileInDir(root(), 'link.txt')).toBeNull();
  });
});

// ── getMimeType ─────────────────────────────────────────

describe('getMimeType', () => {
  it('returns correct type for common image extensions', () => {
    expect(getMimeType('photo.png')).toBe('image/png');
    expect(getMimeType('photo.jpg')).toBe('image/jpeg');
    expect(getMimeType('photo.jpeg')).toBe('image/jpeg');
    expect(getMimeType('photo.gif')).toBe('image/gif');
    expect(getMimeType('photo.webp')).toBe('image/webp');
    expect(getMimeType('icon.svg')).toBe('image/svg+xml');
  });

  it('returns correct type for document extensions', () => {
    expect(getMimeType('file.pdf')).toBe('application/pdf');
    expect(getMimeType('file.txt')).toBe('text/plain');
    expect(getMimeType('file.md')).toBe('text/markdown');
    expect(getMimeType('file.json')).toBe('application/json');
    expect(getMimeType('file.csv')).toBe('text/csv');
  });

  it('returns correct type for video extensions', () => {
    expect(getMimeType('video.mp4')).toBe('video/mp4');
    expect(getMimeType('video.mov')).toBe('video/quicktime');
  });

  it('returns correct type for audio extensions', () => {
    expect(getMimeType('audio.mp3')).toBe('audio/mpeg');
    expect(getMimeType('audio.wav')).toBe('audio/wav');
  });

  it('returns application/octet-stream for unknown extensions', () => {
    expect(getMimeType('file.xyz')).toBe('application/octet-stream');
    expect(getMimeType('file.blah')).toBe('application/octet-stream');
  });

  it('handles .webm as video/webm (special case override)', () => {
    // The code has a special override that returns video/webm for .webm
    expect(getMimeType('file.webm')).toBe('video/webm');
  });

  it('is case-insensitive via lowering the extension', () => {
    expect(getMimeType('photo.PNG')).toBe('image/png');
    expect(getMimeType('file.PDF')).toBe('application/pdf');
  });
});

// ── Moving and deleting folders ─────────────────────────

describe('moveSpaceFolder', () => {
  const folder = 'my-task-abcd';

  it('moves a folder into the archive and back', () => {
    put(`${folder}/canvas.md`, 'hello');
    moveSpaceFolder(tmpDir, folder, true);
    expect(fs.existsSync(path.join(tmpDir, folder))).toBe(false);
    expect(resolveSpaceFolder(tmpDir, folder)).toBe(path.join(tmpDir, '.whim', 'archive', folder));
    moveSpaceFolder(tmpDir, folder, false);
    expect(contentsOf(folder)).toEqual({ 'canvas.md': 'hello' });
    expect(fs.existsSync(path.join(tmpDir, '.whim', 'archive', folder))).toBe(false);
    expect(() => moveSpaceFolder(tmpDir, 'nonexistent', true)).not.toThrow();
  });

  it.each([true, false])('keeps both sets of files when the folder is in both places (archiving: %s)', archive => {
    put(`${folder}/canvas.md`, 'open');
    put(`${folder}/same.md`, 'same');
    put(`${folder}/uploads/new.png`, 'new');
    put(`.whim/archive/${folder}/canvas.md`, 'archived');
    put(`.whim/archive/${folder}/canvas-archived-copy.md`, 'an older copy');
    put(`.whim/archive/${folder}/same.md`, 'same');
    put(`.whim/archive/${folder}/uploads/old.png`, 'old');

    moveSpaceFolder(tmpDir, folder, archive);
    expect(contentsOf(archive ? `.whim/archive/${folder}` : folder)).toEqual({
      'canvas.md': 'open', 'canvas-archived-copy.md': 'an older copy', 'canvas-archived-copy-2.md': 'archived',
      'same.md': 'same', 'uploads/new.png': 'new', 'uploads/old.png': 'old',
    });
    expect(fs.existsSync(path.join(tmpDir, archive ? folder : `.whim/archive/${folder}`))).toBe(false);
  });
});

describe('deleteSpaceFolder', () => {
  it('removes the folder wherever it is', () => {
    put('my-task-abcd/canvas.md', 'live');
    put('.whim/archive/my-task-abcd/canvas.md', 'archived');
    deleteSpaceFolder(tmpDir, 'my-task-abcd');
    expect(fs.readdirSync(tmpDir)).toEqual(['.whim']);
    expect(fs.readdirSync(path.join(tmpDir, '.whim', 'archive'))).toEqual([]);
    expect(() => deleteSpaceFolder(tmpDir, 'nonexistent')).not.toThrow();
  });

  it.each(['', '.', '..', '../victim', 'a/../../victim', '.git', '.whim', '/', 'C:victim', '..\\victim'])('refuses %j', folder => {
    const root = path.join(tmpDir, 'root');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    put('victim/canvas.md', 'not in this workspace');
    expect(() => deleteSpaceFolder(root, folder)).toThrow('Invalid space folder');
    expect(contentsOf('victim')).toEqual({ 'canvas.md': 'not in this workspace' });
    expect(fs.existsSync(path.join(root, '.git'))).toBe(true);
  });
});

// ── Git sync status ─────────────────────────────────────

describe('getGitSyncStatus', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: path.join(tmpDir, 'here'), encoding: 'utf8' });

  it('counts what to push on a branch that was never pushed', async () => {
    put('here/note.md', 'one');
    const here = path.join(tmpDir, 'here');
    expect(await getGitSyncStatus(here)).toMatchObject({ available: false, unavailableReason: 'not-a-repo' });
    expect(await startHistory(here)).toEqual({ ok: true });
    git('checkout', '-q', '-B', 'main');
    expect(await getGitSyncStatus(here)).toMatchObject({ available: false, unavailableReason: 'no-remote', branch: 'main' });

    execFileSync('git', ['init', '-q', '--bare', path.join(tmpDir, 'remote.git')]);
    git('remote', 'add', 'origin', path.join(tmpDir, 'remote.git'));
    expect(await getGitSyncStatus(here)).toMatchObject({ available: true, branch: 'main', ahead: 1, behind: 0 });
    expect(await gitPush(here)).toEqual({ ok: true });
    expect(await getGitSyncStatus(here)).toMatchObject({ available: true, ahead: 0, behind: 0 });
    expect(git('rev-parse', '--abbrev-ref', '@{upstream}').trim()).toBe('origin/main');
  });
});

describe('startHistory', () => {
  it('keeps what is there, also for someone who never told Git their name', async () => {
    put('note.md', 'one');
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(tmpDir, 'no-config'));
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'user.useConfigOnly');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');
    try {
      expect(await startHistory(tmpDir)).toEqual({ ok: true });
      put('note.md', 'two');
      await commitNow(tmpDir);
      expect((await getDocumentHistory(tmpDir, path.join(tmpDir, 'note.md'))).length).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves a repository around the workspace as it is', async () => {
    execFileSync('git', ['init', '-q'], { cwd: tmpDir });
    put('inside/note.md', 'one');
    expect(await startHistory(path.join(tmpDir, 'inside'))).toEqual({ ok: true });
    expect(fs.existsSync(path.join(tmpDir, 'inside', '.git'))).toBe(false);
  });

  it('only happens by itself in an empty folder that no other app syncs', () => {
    const folder = (name: string) => { const dir = path.join(tmpDir, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
    fs.writeFileSync(path.join(folder('empty'), '.DS_Store'), '');
    fs.writeFileSync(path.join(folder('used'), 'taxes.pdf'), '');
    expect(['empty', 'used', 'OneDrive - Contoso/whim', 'Library/CloudStorage/Dropbox/whim', 'My Dropbox notes']
      .filter(name => canStartHistory(folder(name)))).toEqual(['empty', 'My Dropbox notes']);
  });
});

// ── Profile name resolution ─────────────────────────────

describe('parseRepoNameFromRemote', () => {
  it('parses https remotes with .git suffix', () => {
    expect(parseRepoNameFromRemote('https://github.com/patniko/whim.git')).toBe('whim');
  });

  it('parses https remotes without .git', () => {
    expect(parseRepoNameFromRemote('https://github.com/patniko/whim')).toBe('whim');
  });

  it('parses scp-like ssh remotes', () => {
    expect(parseRepoNameFromRemote('git@github.com:patniko/whim.git')).toBe('whim');
  });

  it('parses ssh:// remotes', () => {
    expect(parseRepoNameFromRemote('ssh://git@github.com/acme/my-repo.git')).toBe('my-repo');
  });

  it('handles trailing slashes', () => {
    expect(parseRepoNameFromRemote('https://example.com/group/sub/repo/')).toBe('repo');
  });

  it('parses local path remotes', () => {
    expect(parseRepoNameFromRemote('/Users/me/code/local-repo')).toBe('local-repo');
  });

  it('returns null for empty input', () => {
    expect(parseRepoNameFromRemote('')).toBeNull();
    expect(parseRepoNameFromRemote('   ')).toBeNull();
  });
});

describe('getDefaultProfileName', () => {
  afterEach(() => invalidateProfileNameCache());

  it('falls back to the folder basename when not a git repo', async () => {
    const name = await getDefaultProfileName(tmpDir);
    expect(name).toBe(path.basename(tmpDir));
  });

  it('uses the git remote repo name when an origin is set', async () => {
    const { execSync } = await import('child_process');
    execSync('git init', { cwd: tmpDir });
    execSync('git remote add origin https://github.com/acme/cool-project.git', { cwd: tmpDir });
    const name = await getDefaultProfileName(tmpDir);
    expect(name).toBe('cool-project');
  });
});
