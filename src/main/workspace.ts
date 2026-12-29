import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { execFile, spawn } from 'child_process';
import type { CanvasCommit, GitSyncStatus } from '../shared/ipc-contract';
import { notifyAllWindows } from './notify';
import { getLogRoot as getLogRootForWhim, migrateLegacyEventLog, SNAPSHOT_FILENAME } from './log-store';
import { isSpaceFolderName } from './persistence-schema';
import { hashFile, parseManifest } from './persistence-snapshot';
import { ensureMarkdownH1Title } from '../shared/markdown-title';
import { GitQueue } from './git-queue';
import { startTiming } from '../shared/performance';

const WHIM_DIR = '.whim';
const DB_FILE = 'spaces.db';

const RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

export function getWhimDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, WHIM_DIR);
}

/**
 * Root of the rotated event-log tree (`<workspace>/.whim/events/`).
 *
 * Replaces the legacy single `events.jsonl` file. All write/read code goes
 * through this root and lets `log-store.ts` decide which segment file to
 * touch.
 */
export function getLogRoot(workspaceRoot: string): string {
  return getLogRootForWhim(path.join(workspaceRoot, WHIM_DIR));
}

export function getDbPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, WHIM_DIR, DB_FILE);
}

/**
 * What each machine makes for itself. Syncing the cache's fingerprint made every
 * pull a conflict, and a file that is still being saved is gone before Git reads it.
 */
const FINGERPRINT_FILE = '.whim/db.fingerprint.json';
const IGNORED_PATHS = [
  '.whim/*.db',
  '.whim/*.db.*',
  '.whim/*.db-journal',
  '.whim/*.db-wal',
  '.whim/*.db-shm',
  '.whim/local/',
  `${FINGERPRINT_FILE}*`,
  '.whim-save-*',
  '.*.tmp',
  '*.tmp-[0-9]*-[0-9]*',
  '.whim/events/**/.*',
  '.whim/events/**/*.tmp-*',
  '.whim/events/**/*.torn-*',
  '.whim/events/**/*.damaged-*',
  '*/attachments/',
  '*/uploads/',
  '*/.workspace/',
  '*/.whim/',
  '.whim/archive/*/attachments/',
  '.whim/archive/*/uploads/',
  '.whim/archive/*/.workspace/',
  '.whim/archive/*/.whim/',
];

/**
 * How Git treats the event log. Its line endings are left alone, or every entry
 * would look changed on Windows. Segments only ever grow at the end, so when two
 * machines wrote at the same time both additions are right.
 */
const GIT_ATTRIBUTES = `events/** -text
events/*/events-*.jsonl merge=union
`;

/** Ensure the .whim/ directory and its Git rules exist in the workspace. */
export function initWorkspace(rootPath: string): void {
  const whimDir = getWhimDir(rootPath);

  if (!fs.existsSync(whimDir)) {
    fs.mkdirSync(whimDir, { recursive: true });
  }

  // Migrate the legacy single-file event log into the rotated tree. Safe
  // to call every launch — idempotent if the file is already gone.
  try {
    migrateLegacyEventLog(whimDir);
  } catch (err) {
    console.warn('[workspace] migrateLegacyEventLog failed:', err);
  }

  // Ensure .agents/skills/ directory exists
  const skillsDir = path.join(rootPath, '.agents', 'skills');
  if (!fs.existsSync(skillsDir)) {
    fs.mkdirSync(skillsDir, { recursive: true });
  }

  const attributesPath = path.join(whimDir, '.gitattributes');
  if (!fs.existsSync(attributesPath)) fs.writeFileSync(attributesPath, GIT_ATTRIBUTES);

  const gitignorePath = path.join(rootPath, '.gitignore');
  const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf-8') : '';
  const present = new Set(existing.split(/\r?\n/).map(line => line.trim()));
  const missing = IGNORED_PATHS.filter(entry => !present.has(entry));
  if (missing.length > 0) {
    const nl = existing && !existing.endsWith('\n') ? '\n' : '';
    const heading = present.has('# whim app local cache') ? '' : '# whim app local cache\n';
    fs.appendFileSync(gitignorePath, `${nl}${heading}${missing.join('\n')}\n`);
  }
}

/** Generate a filesystem-safe slug from a description, ending in `suffix`. */
function slugify(text: string, suffix: string): string {
  let slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  if (slug.length > 60) {
    slug = slug.substring(0, 60).replace(/-$/, '');
  }

  // Guard against Windows reserved names
  const firstSegment = slug.split('-')[0];
  if (RESERVED_NAMES.has(firstSegment)) {
    slug = 'space-' + slug;
  }

  return slug ? `${slug}-${suffix}` : suffix;
}

/**
 * Name a new space's folder so that no other space, open or completed, can have
 * the same one. Titles repeat, and a title in another script leaves nothing but
 * the suffix, so the suffix has to be unique by itself.
 */
export function newSpaceFolder(
  workspaceRoot: string, spaceId: string, title: string, isTaken: (name: string) => boolean = () => false,
): string {
  const digits = spaceId.replace(/-/g, '');
  const name = slugify(title, digits.slice(0, 12));
  const { live, archived } = spaceFolderPaths(workspaceRoot, name);
  return isTaken(name) || fs.existsSync(live) || fs.existsSync(archived) ? slugify(title, digits) : name;
}

/**
 * Parse a repository "name" from a git remote URL. Handles https, scp-like ssh
 * (`git@host:owner/repo.git`), local paths, and a trailing `.git`.
 * Returns null when nothing usable can be extracted.
 *
 *   https://github.com/patniko/whim.git  -> "whim"
 *   git@github.com:patniko/whim.git      -> "whim"
 *   /Users/me/code/my-repo/              -> "my-repo"
 */
export function parseRepoNameFromRemote(url: string): string | null {
  if (!url) return null;
  let s = url.trim();
  if (!s) return null;
  s = s.replace(/\/+$/, '');      // drop trailing slashes
  s = s.replace(/\.git$/i, '');   // drop a trailing .git
  const segments = s.split(/[/:]/).filter(Boolean);
  const last = segments.pop();
  return last ? last : null;
}

const profileNameCache = new Map<string, string>();

/**
 * Resolve the default display name for a workspace profile: the git remote
 * repository name (`origin`) when available, otherwise the directory's
 * basename. Results are memoized per path for the life of the process.
 */
export async function getDefaultProfileName(dir: string): Promise<string> {
  const cached = profileNameCache.get(dir);
  if (cached) return cached;

  let name: string | null = null;
  try {
    const url = await runGitOutput(dir, ['remote', 'get-url', 'origin']);
    name = parseRepoNameFromRemote(url);
  } catch {
    // Not a git repo, or no `origin` remote — fall back to the folder name.
  }
  if (!name) {
    name = path.basename(dir.replace(/[/\\]+$/, '')) || dir;
  }
  profileNameCache.set(dir, name);
  return name;
}

/** Drop cached default names (all, or one path). */
export function invalidateProfileNameCache(dir?: string): void {
  if (dir) profileNameCache.delete(dir);
  else profileNameCache.clear();
}

/** Create a subfolder for a space inside the workspace. Returns the folder name (relative). */
export function createSpaceFolder(workspaceRoot: string, spaceId: string, description: string): string {
  const folder = newSpaceFolder(workspaceRoot, spaceId, description);
  fs.mkdirSync(path.join(workspaceRoot, folder), { recursive: true });
  return folder;
}

const CANVAS_FILE = 'canvas.md';
const ARCHIVE_DIR = 'archive';
const ATTACHMENTS_DIR = 'uploads';

const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024; // 25MB

function spaceFolderPaths(workspaceRoot: string, folder: string): { live: string; archived: string } {
  if (!isSpaceFolderName(folder)) throw new Error('Invalid space folder');
  return { live: path.join(workspaceRoot, folder), archived: path.join(workspaceRoot, WHIM_DIR, ARCHIVE_DIR, folder) };
}

/**
 * Where a space's folder is now. Completed spaces move to the archive.
 *
 * A sync can leave ignored files such as uploads behind in the place a folder
 * moved away from, so the canvas decides, not the folder alone.
 */
export function resolveSpaceFolder(workspaceRoot: string, folder: string): string {
  const { live, archived } = spaceFolderPaths(workspaceRoot, folder);
  if (fs.existsSync(path.join(live, CANVAS_FILE))) return live;
  if (fs.existsSync(path.join(archived, CANVAS_FILE))) return archived;
  return fs.existsSync(live) || !fs.existsSync(archived) ? live : archived;
}

/**
 * Where a file in a space's folder can be, relative to the workspace and with
 * forward slashes: outside the archive while the space is open, else inside it.
 */
function bothPlaces(workspaceRoot: string, filePath: string): string[] {
  const relative = path.relative(realpathOrSelf(workspaceRoot), realpathOrSelf(filePath)).split(path.sep).join('/');
  const archive = `${WHIM_DIR}/${ARCHIVE_DIR}/`;
  const open = relative.startsWith(archive) ? relative.slice(archive.length) : relative;
  return [open, archive + open];
}

/** Find a file again after its space was completed or reopened. */
export function followMovedFile(workspaceRoot: string, filePath: string): string {
  if (fs.existsSync(filePath)) return filePath;
  return bothPlaces(workspaceRoot, filePath).map(place => path.join(workspaceRoot, place))
    .find(place => fs.existsSync(place)) ?? filePath;
}

/** Read the canvas content for a space. Returns empty string if file doesn't exist. */
export function readCanvas(workspaceRoot: string, folder: string): string {
  const canvasPath = path.join(resolveSpaceFolder(workspaceRoot, folder), CANVAS_FILE);
  return fs.existsSync(canvasPath) ? fs.readFileSync(canvasPath, 'utf-8') : '';
}

/** Create a space's folder and seed its canvas with initial content. */
export function initSpaceCanvas(workspaceRoot: string, spaceId: string, description: string, body: string | null): string {
  const folder = createSpaceFolder(workspaceRoot, spaceId, description);
  ensureSpaceCanvas(workspaceRoot, folder, body);
  return folder;
}

/** Write a new space's folder and canvas after capture has already returned its name. */
export async function materializeSpaceCanvas(workspaceRoot: string, folder: string, body: string | null): Promise<void> {
  ensureSpaceCanvas(workspaceRoot, folder, body);
}

/**
 * Ensure the folder and canvas of a space whose folder is already named exist.
 * Capture returns before they are written, so a reader can get here first.
 * Never clobbers an existing canvas.
 */
export function ensureSpaceCanvas(workspaceRoot: string, folder: string, body: string | null): void {
  // Completed spaces live under .whim/archive. Recreating the live folder here
  // would shadow the archived canvas on the subsequent read with a blank copy.
  const folderPath = resolveSpaceFolder(workspaceRoot, folder);
  fs.mkdirSync(folderPath, { recursive: true });
  const canvasPath = path.join(folderPath, CANVAS_FILE);
  if (!fs.existsSync(canvasPath)) {
    fs.writeFileSync(canvasPath, body?.trim() ? `${body.trim()}\n` : '', 'utf-8');
  }
}

/**
 * Move a space's folder into the archive or back out of it.
 *
 * Files can be in both places after a sync or after an older version of whim.
 * Then nothing is replaced: the folders are combined, and where two files
 * differ the open one keeps its name.
 */
export function moveSpaceFolder(workspaceRoot: string, folder: string, archive: boolean): void {
  const { live, archived } = spaceFolderPaths(workspaceRoot, folder);
  const [from, to] = archive ? [live, archived] : [archived, live];
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (fs.existsSync(to)) combineFolders(from, to, archive);
  else fs.renameSync(from, to);
}

function combineFolders(from: string, to: string, fromIsOpen: boolean): void {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (!fs.existsSync(target)) fs.renameSync(source, target);
    else if (entry.isDirectory() && fs.statSync(target).isDirectory()) combineFolders(source, target, fromIsOpen);
    else if (hasSameContent(source, target)) fs.rmSync(source);
    else if (fromIsOpen) {
      fs.renameSync(target, archivedCopyName(target));
      fs.renameSync(source, target);
    } else fs.renameSync(source, archivedCopyName(target));
  }
  fs.rmdirSync(from);
}

function hasSameContent(first: string, second: string): boolean {
  const [a, b] = [fs.statSync(first), fs.statSync(second)];
  return a.isFile() && b.isFile() && a.size === b.size && hashFile(first) === hashFile(second);
}

/** A free name next to `file`. For Markdown it is also a page name, so the copy shows up as one. */
function archivedCopyName(file: string): string {
  const { dir, name, ext } = path.parse(file);
  for (let n = 1; ; n++) {
    const candidate = path.join(dir, `${name}-archived-copy${n > 1 ? `-${n}` : ''}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

/** Remove a space folder from disk, wherever it is. */
export function deleteSpaceFolder(workspaceRoot: string, folder: string): void {
  for (const location of Object.values(spaceFolderPaths(workspaceRoot, folder))) {
    fs.rmSync(location, { recursive: true, force: true, maxRetries: 3 });
  }
}

// ── Running Git ─────────────────────────────────────────

/** Long enough for a first commit of a large folder. Killing Git half way can leave its lock behind. */
const LOCAL_GIT_TIMEOUT_MS = 120_000;
/** Never ask in the background, and fail in English so `describeGitError` can tell what happened. */
const gitEnvironment = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });

let gitReady: Promise<void> | undefined;

/** Rejects like a missing program when running `git` would do nothing useful. */
function requireGit(): Promise<void> {
  gitReady ??= findGit().catch(error => { gitReady = undefined; throw error; });
  return gitReady;
}

/** On a Mac without Apple's developer tools, all that `git` does is ask the user to install them. */
async function findGit(): Promise<void> {
  if (process.platform !== 'darwin') return;
  const folder = (process.env.PATH ?? '').split(path.delimiter).find(dir => fs.existsSync(path.join(dir, 'git')));
  if (folder !== '/usr/bin') return;
  await new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/xcode-select', ['-p'], error => {
      if (error) reject(Object.assign(new Error('Git is not installed'), { code: 'ENOENT' }));
      else resolve();
    });
  });
}

/** Run Git. With `visitPath`, its output is a NUL-separated list that can be longer than memory allows. */
async function runGit(
  workspaceRoot: string, args: string[], visitPath?: (file: string) => Promise<void>,
): Promise<void> {
  await requireGit();
  const child = spawn('git', args, {
    cwd: workspaceRoot, timeout: LOCAL_GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnvironment(),
  });
  let error: Error | undefined;
  let stderr = '';
  child.on('error', caught => { error = caught; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr += chunk.slice(0, Math.max(0, 16 * 1024 - stderr.length)); });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  child.stdout.setEncoding('utf8');
  let remainder = '';
  let output = '';
  try {
    for await (const chunk of child.stdout) {
      if (!visitPath) { output += String(chunk).slice(0, Math.max(0, 16 * 1024 - output.length)); continue; }
      remainder += chunk;
      let start = 0;
      let end: number;
      while ((end = remainder.indexOf('\0', start)) !== -1) {
        if (end > start) await visitPath(remainder.slice(start, end));
        start = end + 1;
      }
      remainder = remainder.slice(start);
    }
    const result = await closed;
    if (error) throw error;
    if (result.code !== 0) {
      // Git reports merge conflicts on stdout.
      throw Object.assign(new Error(`git ${args[0]} failed (${result.signal ?? result.code}): ${stderr.trim()}\n${output.trim()}`), result);
    }
    if (remainder) throw new Error('Incomplete Git path listing');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

async function runGitOutput(workspaceRoot: string, args: string[]): Promise<string> {
  await requireGit();
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd: workspaceRoot, timeout: LOCAL_GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: gitEnvironment(),
    }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/** Run a git command with longer timeout for network operations (fetch/push/pull). */
async function runGitNetwork(workspaceRoot: string, args: string[], signal?: AbortSignal): Promise<string> {
  await requireGit();
  const end = startTiming('git.network');
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd: workspaceRoot,
      timeout: 60000,
      maxBuffer: 1024 * 1024,
      signal,
      env: gitEnvironment(),
    }, (err, stdout) => {
      end(!err);
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/** A failure whose message is already meant for the user. */
export class UserFacingError extends Error {}

const UNREACHABLE = "Git couldn't reach the remote. Check your connection and try again.";
const GIT_PROBLEMS: Array<[pattern: RegExp, message: string]> = [
  [/dubious ownership/i, "Git doesn't trust this folder because it belongs to another user."],
  [/index\.lock|another git process/i, 'Another program is using Git in this workspace. Close it and try again.'],
  [/authentication failed|could not read (?:username|password)|permission denied \(|permission to .* denied|prompts disabled|error: 40[13]|host key verification/i,
    "Git couldn't sign in to the remote. Check that you have access to it."],
  [/could not resolve host|unable to access|could not connect|connection (?:timed out|refused|reset)|network is unreachable|could not read from remote/i,
    UNREACHABLE],
  [/\[rejected\]|non-fast-forward|fetch first/i, 'The remote has new changes. Pull first, then push.'],
  [/unrelated histories/i, "This workspace and its remote have nothing in common, so Git can't combine them."],
  [/would be overwritten/i, "Pulling would replace files here that aren't saved in Git. Files over 50 MB are never saved; move them and try again."],
  [/no space left/i, 'Your disk is full. Free up some space and try again.'],
  [/couldn't find remote ref/i, "The remote doesn't have this branch yet. Push first."],
];

function describeGitError(error: unknown): string {
  if (error instanceof UserFacingError) return error.message;
  const { message, killed, signal } = error as Error & { killed?: boolean; signal?: string };
  const known = GIT_PROBLEMS.find(([pattern]) => pattern.test(message));
  if (known) return known[1];
  return killed || signal ? 'Git took too long to answer. Try again.'
    : "Git couldn't finish. Run git status in this workspace to see why.";
}

/** What Git last couldn't do in each workspace. Cleared when it works again. */
const gitProblems = new Map<string, { save?: string; remote?: string }>();

function noteGitResult(workspaceRoot: string, kind: 'save' | 'remote', problem?: string): void {
  const known = gitProblems.get(workspaceRoot) ?? {};
  if (known[kind] === problem) return;
  gitProblems.set(workspaceRoot, { ...known, [kind]: problem });
  void getGitSyncStatus(workspaceRoot).then(status => notifyAllWindows('workspace:git-sync-changed', status))
    .catch(error => console.warn('[workspace] Could not report the Git status:', error));
}

// ── Git operation queue ─────────────────────────────────
// Serializes all git operations to prevent .git/index.lock races.

const gitQueue = new GitQueue();

function enqueueGitOp<T>(fn: () => Promise<T>): Promise<T> {
  return gitQueue.enqueue(fn);
}

export function cancelGitPolling(): void { gitQueue.cancelBackground(); }
export async function drainGitOperations(): Promise<void> {
  if (commitTimer) clearTimeout(commitTimer);
  commitTimer = null;
  await gitQueue.drain();
}

// ── Auto-commit ─────────────────────────────────────────

let commitTimer: ReturnType<typeof setTimeout> | null = null;
const COMMIT_DEBOUNCE_MS = 2000;
const MAX_COMMITTED_FILE_SIZE = 50 * 1024 * 1024;
const EVENTS_PATH = `${WHIM_DIR}/events`;
/** Every commit whim makes happens in the background, where nobody can answer a signing prompt. */
const COMMIT_COMMAND = ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify'];

/** Git refuses to commit when it can't tell who the user is, which someone who never set it up can't help. */
function committer(workspaceRoot: string): Promise<string[]> {
  return runGit(workspaceRoot, ['var', 'GIT_COMMITTER_IDENT'])
    .then(() => [], () => ['-c', 'user.name=whim', '-c', 'user.email=whim@localhost']);
}

async function visitOversizedFiles(
  workspaceRoot: string, args: string[], visit: (file: string) => Promise<void>, visitAny?: (file: string) => void,
): Promise<number> {
  let count = 0;
  await runGit(workspaceRoot, args, async file => {
    visitAny?.(file);
    let stat: fs.Stats;
    try { stat = await fs.promises.lstat(path.join(workspaceRoot, file)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (stat.isFile() && stat.size > MAX_COMMITTED_FILE_SIZE) {
      await visit(file);
      count++;
    }
  });
  return count;
}

/** Stage everything that should be committed. Storage only waits while the event log is read. */
async function stageWorkspace(workspaceRoot: string): Promise<void> {
  let logIsStaged = false;
  if (fs.existsSync(path.join(workspaceRoot, EVENTS_PATH))) {
    const stageLog = () => runGit(workspaceRoot, ['add', '-A', '--', EVENTS_PATH]).then(() => true, error => {
      // The user may have ignored it, and a new workspace has no events yet.
      if (!/ignored by one of|did not match any files/.test(String(error))) throw error;
      return false;
    });
    const storage = await import('./storage');
    logIsStaged = await (storage.isInitialized() ? storage.withStorageBarrier(stageLog) : stageLog());
  }

  const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'whim-git-stage-'));
  try {
    // Stream both the inventory and exclusions: neither stdout nor argv grows
    // with the repository. Git still owns ignore, deletion and pathspec semantics.
    const exclusions = path.join(temporary, 'exclusions');
    let sharesFingerprint = false;
    const output = await fs.promises.open(exclusions, 'w');
    let large: number;
    try {
      // Git fails when told to leave out something it ignores anyway.
      await output.writeFile(logIsStaged ? `.\0:(exclude,literal)${EVENTS_PATH}\0` : '.\0');
      large = await visitOversizedFiles(workspaceRoot, ['ls-files', '-z', '--modified', '--others', '--exclude-standard'],
        file => output.writeFile(`:(exclude,literal)${file}\0`), file => { sharesFingerprint ||= file === FINGERPRINT_FILE; });
    } finally { await output.close(); }
    await runGit(workspaceRoot, ['add', '-A', `--pathspec-from-file=${exclusions}`, '--pathspec-file-nul']);
    // Older versions committed it. Keep the file, but let Git forget about it.
    if (sharesFingerprint) await runGit(workspaceRoot, ['rm', '--cached', '--force', '--quiet', '--ignore-unmatch', '--', FINGERPRINT_FILE]);
    if (large) {
      const staged = path.join(temporary, 'staged');
      const list = await fs.promises.open(staged, 'w');
      let stagedLarge: number;
      try {
        stagedLarge = await visitOversizedFiles(workspaceRoot, ['diff', '--cached', '--name-only', '--relative', '-z'],
          file => list.writeFile(`:(literal)${file}\0`));
      } finally { await list.close(); }
      if (stagedLarge) {
        let hasHead = true;
        try { await runGit(workspaceRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']); }
        catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 1) throw error;
          hasHead = false;
        }
        await runGit(workspaceRoot, [
          ...(hasHead ? ['restore', '--staged'] : ['rm', '--cached', '--force', '--ignore-unmatch']),
          `--pathspec-from-file=${staged}`, '--pathspec-file-nul',
        ]);
      }
      console.warn('[workspace] Excluded oversized files from auto-commit:', { count: large, limitBytes: MAX_COMMITTED_FILE_SIZE });
    }
  } finally {
    await fs.promises.rm(temporary, { recursive: true, force: true });
  }
}

/** Files can move while Git reads them, such as the folder of a space that is completed right then. */
async function stageMovingWorkspace(workspaceRoot: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { return await stageWorkspace(workspaceRoot); }
    catch (error) {
      if (attempt >= 3 || !/no such file|short read|unstable object/i.test(String(error))) throw error;
    }
  }
}

/** Committing now would record a merge that someone, or an agent, is still working on. */
async function refuseDuringMerge(workspaceRoot: string): Promise<void> {
  const gitDir = path.resolve(workspaceRoot, (await runGitOutput(workspaceRoot, ['rev-parse', '--git-dir'])).trim());
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].some(name => fs.existsSync(path.join(gitDir, name)))) {
    throw new UserFacingError('A Git merge in this workspace is unfinished. Finish or cancel it, then whim can save new versions again.');
  }
}

function doCommit(workspaceRoot: string, describe = (time: string) => `space: auto-save ${time}`): Promise<void> {
  return enqueueGitOp(async () => {
    try {
      await refuseDuringMerge(workspaceRoot);
      await stageMovingWorkspace(workspaceRoot);
      try {
        await runGit(workspaceRoot, ['diff', '--cached', '--quiet']);
        noteGitResult(workspaceRoot, 'save');
        return;
      } catch (error) {
        // It exits with 1 when there is something to commit.
        if ((error as { code?: unknown }).code !== 1) throw error;
      }
      const time = new Date().toLocaleString('en-US', {
        month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      });
      await runGit(workspaceRoot, [...await committer(workspaceRoot), ...COMMIT_COMMAND, '-m', describe(time)]);
      noteGitResult(workspaceRoot, 'save');
      // Notify renderer so history panel can refresh
      notifyAllWindows('workspace:committed');
    } catch (error) {
      // A workspace doesn't have to be a Git repository, nor Git installed.
      if (/not a git repository/.test(String(error)) || (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      console.warn('[workspace] Commit failed:', error);
      const problem = describeGitError(error);
      noteGitResult(workspaceRoot, 'save', problem);
      throw new UserFacingError(problem);
    }
  });
}

/**
 * Schedule an auto-commit for the workspace. Debounced so rapid changes
 * (typing, canvas saves, multiple space updates) coalesce into one commit.
 * A failure shows up in the sync status.
 */
export function scheduleAutoCommit(workspaceRoot: string): void {
  if (commitTimer) clearTimeout(commitTimer);
  commitTimer = setTimeout(() => {
    commitTimer = null;
    void doCommit(workspaceRoot).catch(() => {});
  }, COMMIT_DEBOUNCE_MS);
}

/** Commit all pending changes now. Rejects, in words for the user, if they could not be saved. */
export async function commitNow(workspaceRoot: string, describe?: (time: string) => string): Promise<void> {
  if (commitTimer) {
    clearTimeout(commitTimer);
    commitTimer = null;
  }
  await doCommit(workspaceRoot, describe);
}

// ── Git sync ────────────────────────────────────────────

/** Get sync status relative to the upstream tracking branch, or to the remote before there is one. */
export async function getGitSyncStatus(workspaceRoot: string): Promise<GitSyncStatus> {
  const { save, remote } = gitProblems.get(workspaceRoot) ?? {};
  const unavailable = (unavailableReason: GitSyncStatus['unavailableReason'], branch: string | null = null): GitSyncStatus =>
    ({ available: false, unavailableReason, branch, ahead: 0, behind: 0, ...(save ? { problem: save } : {}) });

  try {
    await runGit(workspaceRoot, ['rev-parse', '--git-dir']);
  } catch (error) {
    return unavailable((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'git-not-found' : 'not-a-repo');
  }

  let branch: string;
  try {
    // Unlike rev-parse, this also works before the first commit.
    branch = (await runGitOutput(workspaceRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
  } catch {
    return unavailable('detached-head');
  }
  const problem = save ?? remote;
  const available = (ahead: number, behind: number): GitSyncStatus =>
    ({ available: true, branch, ahead: ahead || 0, behind: behind || 0, ...(problem ? { problem } : {}) });
  try {
    const counts = await runGitOutput(workspaceRoot, ['rev-list', '--count', '--left-right', `HEAD...${branch}@{upstream}`]);
    const [ahead, behind] = counts.trim().split(/\s+/).map(Number);
    return available(ahead, behind);
  } catch { /* It has none yet. The first push sets it. */ }
  try {
    await runGit(workspaceRoot, ['remote', 'get-url', 'origin']);
    return available(Number(await runGitOutput(workspaceRoot, ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'])), 0);
  } catch {
    return unavailable('no-remote', branch);
  }
}

/** Fetch from origin. */
export async function gitFetchOrigin(workspaceRoot: string, background = false): Promise<void> {
  return gitQueue.enqueue(async signal => {
    try {
      await runGitNetwork(workspaceRoot, ['fetch', 'origin', '--quiet'], signal);
      noteGitResult(workspaceRoot, 'remote');
    } catch (error) {
      const problem = describeGitError(error);
      // Being offline is no failure when nobody asked. There is another try soon.
      if (!signal.aborted && !(background && problem === UNREACHABLE)) noteGitResult(workspaceRoot, 'remote', problem);
      throw error;
    }
  }, background);
}

const currentBranch = async (workspaceRoot: string) =>
  (await runGitOutput(workspaceRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

/** Push current branch to origin. Flushes pending auto-commit first. */
export async function gitPush(workspaceRoot: string): Promise<{ ok: true } | { error: string }> {
  try {
    await commitNow(workspaceRoot);
    await enqueueGitOp(async () => {
      const hasUpstream = await runGit(workspaceRoot, ['rev-parse', '--verify', '--quiet', '@{upstream}']).then(() => true, () => false);
      await runGitNetwork(workspaceRoot, ['push', ...(hasUpstream ? [] : ['--set-upstream']), 'origin', await currentBranch(workspaceRoot)]);
    });
    noteGitResult(workspaceRoot, 'remote');
    return { ok: true };
  } catch (error) {
    console.warn('[workspace] Push failed:', error);
    return { error: describeGitError(error) };
  }
}

/**
 * Bring in the commits from origin. When both sides have new ones, Git combines
 * them. If they changed the same text, everything stays as it was and `conflict`
 * is set.
 */
export async function gitPull(workspaceRoot: string): Promise<{ ok: true } | { error: string; conflict?: boolean }> {
  try {
    const storage = await import('./storage');
    await commitNow(workspaceRoot);
    const merged = await enqueueGitOp(async () => {
      const generation = storage.getStorageGeneration();
      await runGitNetwork(workspaceRoot, ['fetch', 'origin', await currentBranch(workspaceRoot)]);
      if (generation !== storage.getStorageGeneration()) throw new UserFacingError('You switched workspaces during the pull. Try again.');
      const endReconcile = startTiming('git.reconcile');
      try {
        const result = await storage.withStorageBarrier(() => mergeFetchedCommits(workspaceRoot));
        endReconcile();
        return result;
      } catch (error) { endReconcile(false); throw error; }
    });
    noteGitResult(workspaceRoot, 'remote');
    if (!merged) {
      return { error: 'The same text was changed here and on another computer, so Git needs help combining them.', conflict: true };
    }
    // After the barrier: these wait for storage, which the barrier holds back.
    await storage.applyIncomingChanges().catch(error => {
      console.error('[workspace] Could not read the pulled changes:', error);
      throw new UserFacingError("The changes were pulled, but whim couldn't read them. Restart whim to see them.");
    });
    await refreshAfterPull(workspaceRoot);
    notifyAllWindows('workspace:committed');
    return { ok: true };
  } catch (error) {
    console.warn('[workspace] Pull failed:', error);
    return { error: describeGitError(error) };
  }
}

/** The files are here and the log has been read, so what fails now catches up on the next start. */
async function refreshAfterPull(workspaceRoot: string): Promise<void> {
  const { syncCanvasContent } = await import('./storage');
  const { syncAllSkills } = await import('./skill-watcher');
  const { refreshOpenDocuments } = await import('./canvas-watcher');
  for (const refresh of [
    () => syncCanvasContent(workspaceRoot),
    () => syncAllSkills(workspaceRoot),
    refreshOpenDocuments,
  ]) {
    try { await refresh(); }
    catch (error) { console.error('[workspace] Could not refresh everything after a pull:', error); }
  }
}

async function mergeFetchedCommits(workspaceRoot: string): Promise<boolean> {
  try {
    await runGit(workspaceRoot, ['merge', '--quiet', '--ff-only', 'FETCH_HEAD']);
    return true;
  } catch (error) {
    if (!/fast-forward|diverg/i.test(String(error))) throw error;
  }
  try {
    await runGit(workspaceRoot, [...await committer(workspaceRoot), '-c', 'commit.gpgsign=false', 'merge', '--quiet', '--no-ff', '--no-verify', '-m', 'space: merge changes from another computer', 'FETCH_HEAD']);
    return true;
  } catch (error) {
    const isConflict = /conflict/i.test(String(error));
    if (isConflict && await settleOwnConflicts(workspaceRoot).catch(reason => {
      console.warn('[workspace] Could not settle a merge conflict:', reason);
      return false;
    })) return true;
    // It fails if the merge never got as far as changing anything.
    const aborted = await runGit(workspaceRoot, ['merge', '--abort']).then(() => true, () => false);
    if (isConflict && aborted) return false;
    throw error;
  }
}

/** Finish a merge that only conflicts in files whim writes itself. */
async function settleOwnConflicts(workspaceRoot: string): Promise<boolean> {
  const conflicts: string[] = [];
  await runGit(workspaceRoot, ['diff', '--name-only', '--relative', '--diff-filter=U', '-z'], async file => { conflicts.push(file); });
  for (const file of conflicts) {
    // This is the other computer's. Ours is written when the cache closes.
    if (file === FINGERPRINT_FILE) await runGit(workspaceRoot, ['rm', '--force', '--quiet', '--', file]);
    else if (file === `${EVENTS_PATH}/${SNAPSHOT_FILENAME}`) await mergeSnapshots(workspaceRoot, file);
    // One side folded this segment into its snapshot while the other still added to it.
    else if (/^\.whim\/events\/\d{4}-\d{2}\/events-\d+\.jsonl$/.test(file)) await runGit(workspaceRoot, ['add', '--', file]);
    else return false;
  }
  await runGit(workspaceRoot, [...await committer(workspaceRoot), ...COMMIT_COMMAND, '--no-edit']);
  return true;
}

/**
 * Two computers folded old segments away separately. If one snapshot stands for
 * everything the other does, it is enough. Otherwise keep both: reading the log
 * takes the newest version of each entry and writes one snapshot again.
 */
async function mergeSnapshots(workspaceRoot: string, file: string): Promise<void> {
  const [ours, theirs] = await Promise.all([2, 3].map(stage => runGitOutput(workspaceRoot, ['show', `:${stage}:./${file}`])));
  const covers = (text: string) => new Set(parseManifest(JSON.parse(text.slice(0, text.indexOf('\n'))).data).covered
    .map(segment => `${segment.path} ${segment.sha256}`));
  const [oursCovers, theirsCovers] = [covers(ours), covers(theirs)];
  const includes = (all: Set<string>, some: Set<string>) => [...some].every(segment => all.has(segment));
  const content = includes(oursCovers, theirsCovers) ? ours : includes(theirsCovers, oursCovers) ? theirs : ours + theirs;
  fs.writeFileSync(path.join(workspaceRoot, file), content);
  await runGit(workspaceRoot, ['add', '--', file]);

  // Git deletes a chunk that only one side stopped using.
  for (const [, chunk] of content.matchAll(/"op":"snapshot\.chunk","data":\{"path":"(snapshots\/[a-f0-9]{64}\.jsonl)"/g)) {
    const chunkFile = `${EVENTS_PATH}/${chunk}`;
    if (fs.existsSync(path.join(workspaceRoot, chunkFile))) continue;
    await runGit(workspaceRoot, ['checkout', 'HEAD', '--', chunkFile])
      .catch(() => runGit(workspaceRoot, ['checkout', 'MERGE_HEAD', '--', chunkFile]));
  }
}

// ── Version history ─────────────────────────────────────

/** Why a workspace has no version history, or null if it does. */
export async function whyNoHistory(workspaceRoot: string): Promise<'not-a-repo' | 'git-not-found' | null> {
  const { unavailableReason } = await getGitSyncStatus(workspaceRoot);
  return unavailableReason === 'not-a-repo' || unavailableReason === 'git-not-found' ? unavailableReason : null;
}

/** Give a workspace a version history, starting with everything that is in it now. */
export async function startHistory(workspaceRoot: string): Promise<{ ok: true } | { error: string }> {
  try {
    if (await whyNoHistory(workspaceRoot)) await enqueueGitOp(() => runGit(workspaceRoot, ['init', '--quiet']));
    await commitNow(workspaceRoot);
    return { ok: true };
  } catch (error) {
    console.warn('[workspace] Could not start a version history:', error);
    return { error: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'Install Git first, then try again.' : describeGitError(error) };
  }
}

/** Folders that another app keeps in sync. Those apps and Git get in each other's way. */
const SYNCED_FOLDER = /[/\\](?:CloudStorage|Mobile Documents|OneDrive[^/\\]*|Dropbox[^/\\]*|Google ?Drive[^/\\]*|iCloud ?Drive)(?:[/\\]|$)/i;

/**
 * Whether whim may start a version history without asking: only in a folder
 * with nothing in it yet, so that no files are copied that the user didn't
 * expect. Ask before `initWorkspace`, which puts the first files there.
 */
export function canStartHistory(workspaceRoot: string): boolean {
  return !SYNCED_FOLDER.test(workspaceRoot)
    && fs.readdirSync(workspaceRoot).every(name => ['.DS_Store', 'desktop.ini', 'Thumbs.db'].includes(name));
}

/** Commits that changed a document, newest first. */
export async function getDocumentHistory(workspaceRoot: string, filePath: string, limit = 50): Promise<CanvasCommit[]> {
  const SEPARATOR = '---COMMIT---';
  let raw: string;
  try {
    raw = await runGitOutput(workspaceRoot, [
      '-c', 'core.quotepath=off', 'log', `--max-count=${limit}`, '--name-status', '-M100%',
      `--format=${SEPARATOR}%n%H%n%h%n%s%n%aI%n%ar`,
      '--', ...bothPlaces(workspaceRoot, filePath).map(file => `:(literal)${file}`),
    ]);
  } catch {
    return [];
  }
  return raw.split(`${SEPARATOR}\n`).flatMap(block => {
    const [sha, shortSha, message, date, relativeDate, ...rest] = block.split('\n');
    const changes = rest.filter(line => line !== '');
    // Moving to or from the archive isn't a new version.
    if (!changes.length || changes.every(change => change.startsWith('R100'))) return [];
    return [{ sha, shortSha, message, date, relativeDate, filesChanged: changes.map(change => change.split('\t').pop()!) }];
  });
}

/** A document's text at a commit, or at HEAD. */
export async function getDocumentVersion(workspaceRoot: string, filePath: string, sha: string): Promise<string> {
  if (/^(?:HEAD|[0-9a-f]{7,64})$/.test(sha)) {
    for (const file of bothPlaces(workspaceRoot, filePath)) {
      try { return await runGitOutput(workspaceRoot, ['show', `${sha}:./${file}`]); } catch { /* it was in the other place */ }
    }
  }
  throw new UserFacingError("This version couldn't be read from Git.");
}

// ── Attachment handling ─────────────────────────────────

/** Sanitize a filename for safe filesystem use. */
function sanitizeFilename(name: string): string {
  // Remove path separators and null bytes
  let safe = name.replace(/[/\\:\0]/g, '_');
  // Remove leading dots (hidden files)
  safe = safe.replace(/^\.+/, '');
  // Guard against Windows reserved names
  const baseName = safe.split('.')[0].toLowerCase();
  if (RESERVED_NAMES.has(baseName)) {
    safe = '_' + safe;
  }
  // Truncate to reasonable length
  if (safe.length > 200) {
    const ext = path.extname(safe);
    safe = safe.substring(0, 200 - ext.length) + ext;
  }
  return safe || 'attachment';
}

/** Deduplicate a filename by adding a numeric suffix. */
function deduplicateFilename(dir: string, name: string): string {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let n = 1;
  while (fs.existsSync(path.join(dir, `${base} (${n})${ext}`))) n++;
  return `${base} (${n})${ext}`;
}

export interface SaveAttachmentResult {
  success: boolean;
  relativePath?: string;
  filename?: string;
  error?: string;
}

/** Save a file next to a document, in the uploads folder of `directory`. */
export function saveAttachment(workspaceRoot: string, directory: string, filename: string, data: Uint8Array): SaveAttachmentResult {
  if (data.length > MAX_ATTACHMENT_SIZE) {
    return { success: false, error: `This file is larger than ${MAX_ATTACHMENT_SIZE / 1024 / 1024} MB, so it can't be added.` };
  }
  // Not created here: if a space was completed in the meantime, a new folder in
  // its old place would hide the one in the archive.
  if (!fs.existsSync(directory)) return { success: false, error: 'This canvas has just moved. Try adding the file again.' };

  const uploads = path.join(directory, ATTACHMENTS_DIR);
  if (!isPathInside(workspaceRoot, uploads)) return { success: false, error: "Files can't be added outside the workspace." };
  fs.mkdirSync(uploads, { recursive: true });
  const name = deduplicateFilename(uploads, sanitizeFilename(filename));
  fs.writeFileSync(path.join(uploads, name), data);
  return { success: true, relativePath: `${ATTACHMENTS_DIR}/${name}`, filename: name };
}

/**
 * True when `candidate` resolves to `root` itself or something beneath it.
 *
 * A bare `startsWith(root)` treats `/w/foo-private` as inside `/w/foo`,
 * because the shared prefix ends mid-segment. `realpath` is applied where the
 * path exists so a symlink inside the space cannot point out of it — which
 * matters more now that these helpers back channels the web remote can reach.
 */
function isPathInside(root: string, candidate: string): boolean {
  const realRoot = realpathOrSelf(root);
  const realCandidate = realpathOrSelf(candidate);
  if (realCandidate === realRoot) return true;
  const relative = path.relative(realRoot, realCandidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * `realpath` of the deepest part of `target` that exists, with the missing
 * tail appended.
 *
 * A file being written does not exist yet, so it cannot be realpath'd
 * directly — but its parent can, and that is where a symlink would have to
 * be. Resolving only one side would also break on macOS, where the root
 * realpaths to `/private/var/...` while an unresolved candidate stays
 * `/var/...` and every comparison fails.
 */
function realpathOrSelf(target: string): string {
  let current = path.resolve(target);
  const trailing: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...trailing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      trailing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolve `relativePath` inside `root`, or null if it escapes or is missing.
 *
 * The one place the containment check lives, so every caller that serves a
 * file to a canvas — over IPC or over the web remote's HTTP endpoint — gets
 * the same symlink-aware guard rather than its own approximation of one.
 */
export function resolveFileInDir(root: string, relativePath: string): string | null {
  let decoded = relativePath;
  // Markdown links escape spaces and other characters that file names contain.
  try { decoded = decodeURIComponent(relativePath); } catch { /* a plain % in the name */ }
  for (const candidate of [relativePath, decoded]) {
    const resolved = path.resolve(root, `.${path.sep}${candidate}`);
    if (isPathInside(root, resolved) && fs.existsSync(resolved)) return resolved;
  }
  return null;
}

/** True when `candidate` is contained by `root` (symlinks resolved). */
export function isPathContainedBy(root: string, candidate: string): boolean {
  return isPathInside(root, candidate);
}

/** Get MIME type from file extension. */
export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap: Record<string, string> = {
    // Images
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp', '.ico': 'image/x-icon',
    // Audio
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
    '.webm': 'audio/webm',
    // Video
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
    '.mkv': 'video/x-matroska', '.webm_v': 'video/webm',
    // Documents
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
    '.json': 'application/json', '.csv': 'text/csv',
    '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    // Code
    '.js': 'application/javascript', '.ts': 'text/typescript',
    '.html': 'text/html', '.css': 'text/css',
    '.zip': 'application/zip', '.tar': 'application/x-tar', '.gz': 'application/gzip',
  };
  // Special handling for .webm (could be audio or video)
  if (ext === '.webm') return 'video/webm';
  return mimeMap[ext] || 'application/octet-stream';
}

// ── Child pages ──────────────────────────────────────────

const PAGE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED_PAGE_NAMES = new Set(['canvas', 'uploads', 'reports', '.whim', '.workspace', '.git', '.ds_store']);

/** Validate and normalize a page name to a safe filename slug. */
function sanitizePageName(name: string): string | null {
  // Normalize: trim, lowercase, replace spaces/underscores with hyphens, strip invalid chars
  let slug = name.trim().toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');

  if (!slug || !PAGE_SLUG_PATTERN.test(slug)) return null;
  if (RESERVED_PAGE_NAMES.has(slug)) return null;
  if (slug.length > 80) slug = slug.slice(0, 80).replace(/-$/, '');
  return slug;
}

/** Create a new child page in a space folder. Returns the sanitized page slug. */
export function createPage(workspaceRoot: string, folder: string, pageName: string): { page: string } | { error: string } {
  const slug = sanitizePageName(pageName);
  if (!slug) return { error: 'Invalid page name. Use letters, numbers, and hyphens only.' };

  const folderRoot = resolveSpaceFolder(workspaceRoot, folder);
  const pagePath = path.join(folderRoot, `${slug}.md`);

  // Safety: ensure resolved path is inside the space folder
  const resolved = path.resolve(pagePath);
  if (!isPathInside(folderRoot, resolved)) {
    return { error: 'Invalid page path' };
  }

  if (fs.existsSync(pagePath)) return { error: 'A page with that name already exists.' };

  fs.writeFileSync(pagePath, ensureMarkdownH1Title('', pageName).content, 'utf-8');
  return { page: slug };
}

/** Read a child page's content. */
export function readPage(workspaceRoot: string, folder: string, pageName: string): { content: string } | { error: string } {
  const resolvedPage = resolvePagePath(workspaceRoot, folder, pageName);
  if ('error' in resolvedPage) return resolvedPage;
  const pagePath = resolvedPage.path;

  if (!fs.existsSync(pagePath)) return { error: 'Page not found' };
  return { content: fs.readFileSync(pagePath, 'utf-8') };
}

/** The file of a page. Agents and other apps name files as they like, so an exact name comes first. */
export function resolvePagePath(workspaceRoot: string, folder: string, pageName: string): { path: string } | { error: string } {
  const folderRoot = resolveSpaceFolder(workspaceRoot, folder);
  const isPlainName = !/[/\\:]/.test(pageName) && !pageName.includes('\0');
  const slug = sanitizePageName(pageName);
  const names = [
    ...(isPlainName && !RESERVED_PAGE_NAMES.has(pageName.toLowerCase()) ? [pageName] : []),
    ...(slug ? [slug] : []),
  ].map(name => path.join(folderRoot, `${name}.md`)).filter(file => isPathInside(folderRoot, file));
  const pagePath = names.find(file => fs.existsSync(file)) ?? (slug ? names[names.length - 1] : undefined);
  return pagePath ? { path: pagePath } : { error: 'Invalid page name' };
}

/** List all child pages in a space folder (all .md files except canvas.md). */
export function listPages(workspaceRoot: string, folder: string): string[] {
  const folderRoot = resolveSpaceFolder(workspaceRoot, folder);
  if (!fs.existsSync(folderRoot)) return [];

  try {
    return fs.readdirSync(folderRoot, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name.toLowerCase() !== CANVAS_FILE)
      .map(entry => entry.name.slice(0, -'.md'.length))
      .sort();
  } catch {
    return [];
  }
}
