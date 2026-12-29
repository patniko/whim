import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const app = vi.hoisted(() => ({ workspace: '', sent: [] as [channel: string, ...args: any[]][] }));
vi.mock('worker_threads', async original =>
  (await import('../fixtures/real-workers.mjs')).withRealWorkers(await original()));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, shell: { openPath: vi.fn(), openExternal: vi.fn() } }));
vi.mock('../notify', () => ({ notifyAllWindows: (...event: [string, ...any[]]) => { app.sent.push(event); } }));
vi.mock('../config', () => ({ getConfigValue: (key: string) => ({ workspace: app.workspace, sessions: {} })[key] }));
vi.mock('../window-manager', () => ({ openFileInNewWindow: vi.fn(), isWorkspaceMdFile: () => true }));

import { removeFolder, untilNoticed } from '../fixtures/real-workers.mjs';
import { stopAllWatchers, withDocumentFile } from '../canvas-watcher';
import { registerCanvasHandlers } from '../ipc/canvas-handlers';
import { callRegisteredHandler } from '../ipc/registry';
import { closeDatabase, createSpace, deleteSpace, getSpaceSummary, indexSkills, initDatabase, withStorageBarrier } from '../storage';
import { commitNow, drainGitOperations, getDbPath, getLogRoot, initWorkspace } from '../workspace';
import { completeSpace, reopenSpace } from './space-status';
import { editDocument, resolveDocument } from './canvas-editor-state';
import { resolveCommentLaunchTarget } from './comment-launch-target';
import type { Space } from '../../shared/types';
import { joinComments, splitCanvasDocument } from '../../shared/canvas-document';

registerCanvasHandlers();
const call = (channel: string, ...args: unknown[]) => callRegisteredHandler(channel, args) as Promise<any>;
const git = (...args: string[]) => execFileSync('git', args, { cwd: app.workspace, encoding: 'utf8' });
const fileOf = async (documentId: string) => (await resolveDocument(documentId)).filePath;
const textOf = async (documentId: string) => fs.readFileSync(await fileOf(documentId), 'utf8');
const updatesOf = (documentId: string) => app.sent
  .filter(([channel, update]) => channel === 'canvas:content-updated' && update.spaceId === documentId)
  .map(([, update]) => update.content);

let space: Space;
beforeEach(async () => {
  app.workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-documents-'));
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  initWorkspace(app.workspace);
  await initDatabase(getDbPath(app.workspace), getLogRoot(app.workspace));
  space = await createSpace({ body: '# Plan\n\nFirst\n\nSecond\n' });
  app.sent.length = 0;
});
afterEach(async () => {
  stopAllWatchers();
  await drainGitOperations();
  await closeDatabase();
  removeFolder(app.workspace);
});

/** One document of each kind, holding the same text. */
const kinds: [kind: string, create: () => Promise<string>][] = [
  ['a space', async () => space.id],
  ['a page', async () => {
    const { page } = await call('canvas:create-page', space.id, 'Notes');
    const id = `__page__${space.id}/${page}`;
    fs.writeFileSync(await fileOf(id), '# Plan\n\nFirst\n\nSecond\n');
    return id;
  }],
  ['a workspace file', async () => {
    const file = path.join(app.workspace, 'docs', 'my notes.md');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '# Plan\n\nFirst\n\nSecond\n');
    return `__file__${encodeURIComponent(file)}`;
  }],
  ['a skill', async () => {
    const folder = path.join(app.workspace, '.agents', 'skills', 'review');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'SKILL.md'), '# Plan\n\nFirst\n\nSecond\n');
    await indexSkills(app.workspace);
    return '__skill__review';
  }],
];

describe.each(kinds)('two clients with %s open', (_kind, create) => {
  it('keeps what both of them wrote', async () => {
    const id = await create();
    const { content: base } = await call('canvas:read', id);
    expect(await call('canvas:read', id)).toEqual({ content: base });
    app.sent.length = 0;

    const edited = base.replace('Second', 'Second, by B');
    expect(await call('canvas:write', id, edited, base)).toEqual({ success: true });
    expect(updatesOf(id)).toEqual([edited]);

    expect(await call('canvas:close', id, null)).toEqual({ success: true });
    expect(await call('canvas:close', id, base, base)).toEqual({ success: true, content: edited });
    expect(await textOf(id)).toBe(edited);

    const both = edited.replace('First', 'First, by A');
    expect(await call('canvas:write', id, base.replace('First', 'First, by A'), base)).toEqual({ success: true, content: both });
    expect(await textOf(id)).toBe(both);
    expect(updatesOf(id)).toEqual([edited, both]);
  });

  it('still tells the other one about changes after one of them closes', async () => {
    const id = await create();
    await call('canvas:read', id);
    await call('canvas:read', id);
    await call('canvas:close', id, null);
    app.sent.length = 0;

    fs.writeFileSync(await fileOf(id), '# Plan\n\nFrom another app\n');
    await vi.waitFor(() => expect(updatesOf(id)).toEqual(['# Plan\n\nFrom another app\n']), 5000);
  });
});

describe('saving', () => {
  it('stores the text exactly as it was sent', async () => {
    const [, createSkill] = kinds[3]!;
    const id = await createSkill();
    const text = '---\r\nname: "review"   # keep\r\n---\r\n\r\n\r\n* one\r\n*  two  \r\n';
    expect(await call('canvas:write', id, text, (await call('canvas:read', id)).content)).toEqual({ success: true });
    expect(await textOf(id)).toBe(text);
  });

  it('never replaces newer text for a caller that does not say what it started from', async () => {
    const file = await fileOf(space.id);
    const text = '# Plan\n\nNobody has read this\n\nSecond\n';
    fs.writeFileSync(file, text);
    expect(await call('canvas:write', space.id, '# Plan\n\nMine\n')).toMatchObject({ success: false, error: expect.stringContaining('changed') });
    expect(fs.readFileSync(file, 'utf8')).toBe(text);

    await call('canvas:read', space.id);
    fs.writeFileSync(file, text.replace('Second', 'Second, by an agent'));
    // Browsers send null for an argument they leave out.
    await call('canvas:write', space.id, text.replace('Nobody has', 'I have'), null);
    expect(fs.readFileSync(file, 'utf8')).toBe('# Plan\n\nI have read this\n\nSecond, by an agent\n');
  });

  it("keeps an agent's reply and what the user typed meanwhile", async () => {
    const thread = { id: 'a', quote: 'First', anchor: {}, comments: [{ body: 'Why?', updatedAt: '2026-01-01' }] };
    const base = joinComments('# Plan\n\nFirst\n\nSecond\n', [thread]);
    fs.writeFileSync(await fileOf(space.id), base);
    await call('canvas:read', space.id);

    const answered = { ...thread, comments: [...thread.comments, { body: 'Because.', updatedAt: '2026-01-02' }] };
    expect(await editDocument({ documentId: space.id }, text => joinComments(splitCanvasDocument(text).body, [answered]))).toBe(true);
    const { content } = await call('canvas:write', space.id, base.replace('Second', 'Second, typed'), base);
    expect(splitCanvasDocument(content)).toMatchObject({ body: '# Plan\n\nFirst\n\nSecond, typed', threads: [answered] });
    expect(await textOf(space.id)).toBe(content);
  });

  it('merges long texts in a worker', async () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `Line ${i} 😀`);
    const base = lines.join('\n');
    fs.writeFileSync(await fileOf(space.id), base.replace('Line 10 ', 'Line ten '));
    const { content } = await call('canvas:write', space.id, base.replace('Line 3990 ', 'Line last '), base);
    expect(content).toBe(base.replace('Line 10 ', 'Line ten ').replace('Line 3990 ', 'Line last '));
  });

  it('follows a space into the archive while it is open', async () => {
    const { content: base } = await call('canvas:read', space.id);
    await completeSpace(space, {});
    const edited = base.replace('Second', 'Written after it was completed');
    expect(await call('canvas:close', space.id, edited, base)).toEqual({ success: true });
    expect(fs.existsSync(path.join(app.workspace, space.folder!))).toBe(false);
    expect(fs.readFileSync(path.join(app.workspace, '.whim', 'archive', space.folder!, 'canvas.md'), 'utf8')).toBe(edited);
  });

  it('saves only what it can open again', async () => {
    // Three bytes each, so this is within the limit as a number of characters.
    const long = '文'.repeat(3 * 1024 * 1024);
    const { content } = await call('canvas:read', space.id);
    expect(await call('canvas:write', space.id, long, content)).toEqual({ success: false, error: expect.stringContaining('up to 8 MB') });
    expect(await textOf(space.id)).toBe(content);
    fs.writeFileSync(await fileOf(space.id), long);
    expect(await call('canvas:read', space.id)).toEqual({ content: '', error: expect.stringContaining('up to 8 MB') });
  });

  it('finds a space that is completed right when it is opened or edited', async () => {
    const file = await fileOf(space.id);
    let release!: () => void;
    // Both have found the file by now, and wait to use it.
    const busy = withDocumentFile(file, () => new Promise<void>(resolve => { release = resolve; }));
    const reply = editDocument({ documentId: space.id }, text => `${text}Reply\n`);
    const opened = call('canvas:read', space.id);
    await getSpaceSummary(space.id);
    await completeSpace(space, {});
    release();
    await busy;
    expect(await reply).toBe(true);
    expect(await opened).toEqual({ content: '# Plan\n\nFirst\n\nSecond\nReply\n' });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('updates the title in the list', async () => {
    const { content } = await call('canvas:read', space.id);
    await call('canvas:write', space.id, content.replace('# Plan', '# Better plan'), content);
    expect(app.sent).toContainEqual(['space:title-updated', { spaceId: space.id, title: 'Better plan' }]);
    expect(await getSpaceSummary(space.id)).toMatchObject({ description: 'Better plan' });
  });

  it('finds a page by the name its file has, for editing and for agents', async () => {
    const file = path.join(path.dirname(await fileOf(space.id)), 'Meeting Notes.md');
    fs.writeFileSync(file, 'Agreed\n');
    expect(await call('canvas:list-pages', space.id)).toEqual({ pages: ['Meeting Notes'] });
    const id = `__page__${space.id}/Meeting%20Notes`;
    expect(await call('canvas:read', id)).toEqual({ content: 'Agreed\n' });
    expect(await resolveCommentLaunchTarget(id, app.workspace)).toMatchObject({ documentPath: file, documentDisplayName: 'Meeting Notes.md' });
    expect(await resolveCommentLaunchTarget(`__page__${space.id}/other`, app.workspace)).toEqual({ error: 'page_not_found' });
  });

  it('says when a document is gone, and to keep what is still on screen', async () => {
    const { content } = await call('canvas:read', space.id);
    await deleteSpace(space.id);
    expect(await call('canvas:read', space.id)).toEqual({ content: '', error: 'This space was deleted.' });
    expect(await call('canvas:write', space.id, `${content}More`, content))
      .toEqual({ success: false, error: 'This space was deleted. Copy your text to keep it.' });
  });

  it('only opens Markdown files inside the workspace', async () => {
    const outside = path.join(path.dirname(app.workspace), 'outside.md');
    for (const file of [outside, path.join(app.workspace, '..', 'outside.md'), path.join(app.workspace, 'data.json'), 'docs/notes.md']) {
      const id = `__file__${encodeURIComponent(file)}`;
      expect(await call('canvas:read', id)).toEqual({ content: '', error: expect.stringContaining("isn't a Markdown file in your workspace") });
      expect(await call('canvas:write', id, 'text')).toMatchObject({ success: false });
    }
    expect(fs.existsSync(outside)).toBe(false);
  });
});

describe('noticing changes made elsewhere', { timeout: 30_000 }, () => {
  it('reports each of them once, and its own saves only when they happen', async () => {
    const { content } = await call('canvas:read', space.id);
    const file = await fileOf(space.id);
    const saved = `${content}\nSaved here\n`;
    await call('canvas:write', space.id, saved, content);
    await untilNoticed(() => {
      // Many editors replace a file instead of writing into it.
      fs.writeFileSync(`${file}.tmp`, '# Renamed\n');
      fs.renameSync(`${file}.tmp`, file);
    }, () => expect(app.sent).toContainEqual(['space:title-updated', { spaceId: space.id, title: 'Renamed' }]));
    expect(updatesOf(space.id)).toEqual([saved, '# Renamed\n']);
  });

  it('follows a space into the archive and back', async () => {
    await call('canvas:read', space.id);
    const completed = (await completeSpace(space, {}))!;
    const archived = await fileOf(space.id);
    await untilNoticed(() => fs.writeFileSync(archived, 'Archived\n'), () => expect(updatesOf(space.id)).toEqual(['Archived\n']));
    await reopenSpace(completed, {}, 'unarchived');
    const open = await fileOf(space.id);
    await untilNoticed(() => fs.writeFileSync(open, 'Open again\n'), () => expect(updatesOf(space.id)).toEqual(['Archived\n', 'Open again\n']));
  });

  it('catches up when storage was too busy to look', async () => {
    await call('canvas:read', space.id);
    const file = await fileOf(space.id);
    let release!: () => void;
    let barrier!: Promise<void>;
    await new Promise<void>(held => {
      barrier = withStorageBarrier(() => {
        held();
        return new Promise(resolve => { release = resolve; });
      });
    });
    const waiting = Array.from({ length: 256 }, () => getSpaceSummary(space.id));
    await expect(getSpaceSummary(space.id)).rejects.toThrow('Storage busy');
    fs.writeFileSync(file, 'Changed meanwhile\n');
    await new Promise(resolve => { setTimeout(resolve, 1500); });
    release();
    await Promise.all([barrier, ...waiting]);
    await vi.waitFor(() => expect(updatesOf(space.id)).toEqual(['Changed meanwhile\n']), { timeout: 20_000 });
  });

  it('catches up when a workspace switch is cancelled', async () => {
    await call('canvas:read', space.id);
    const resume = stopAllWatchers();
    const file = await fileOf(space.id);
    fs.writeFileSync(file, 'Missed\n');
    await resume();
    expect(updatesOf(space.id)).toEqual(['Missed\n']);
    await untilNoticed(() => fs.writeFileSync(file, 'Noticed\n'), () => expect(updatesOf(space.id)).toEqual(['Missed\n', 'Noticed\n']));
  });
});

describe('version history', () => {
  it.each(kinds.slice(0, 2))('restores %s without losing what was typed since the last commit', async (_kind, create) => {
    const id = await create();
    const original = await textOf(id);
    await commitNow(app.workspace);
    fs.writeFileSync(await fileOf(id), original.replace('Second', 'Typed a moment ago'));
    const { commits: [oldest] } = await call('canvas:history', id);
    app.sent.length = 0;

    expect(await call('canvas:restore', id, oldest.sha)).toEqual({ success: true });
    expect(await textOf(id)).toBe(original);
    expect(updatesOf(id)).toEqual([original]);

    const { commits } = await call('canvas:history', id);
    expect(commits).toHaveLength(3);
    expect(await call('canvas:preview-version', id, commits[1].sha)).toEqual({ content: original.replace('Second', 'Typed a moment ago') });
  });

  it('keeps the current text when it could not be saved first', async () => {
    await call('canvas:read', space.id);
    await commitNow(app.workspace);
    const { commits: [oldest] } = await call('canvas:history', space.id);
    fs.writeFileSync(await fileOf(space.id), 'Only here\n');
    fs.writeFileSync(path.join(app.workspace, '.git', 'index.lock'), '');

    const result = await call('canvas:restore', space.id, oldest.sha);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('nothing was restored') });
    expect(await textOf(space.id)).toBe('Only here\n');
  });

  it('keeps the current text when Git no longer tracks the file', async () => {
    await call('canvas:read', space.id);
    await commitNow(app.workspace);
    const { commits: [oldest] } = await call('canvas:history', space.id);
    git('rm', '--cached', '--quiet', '-r', space.folder!);
    fs.appendFileSync(path.join(app.workspace, '.gitignore'), `${space.folder}/\n`);
    fs.writeFileSync(await fileOf(space.id), 'Only here\n');

    expect(await call('canvas:restore', space.id, oldest.sha))
      .toMatchObject({ success: false, error: expect.stringContaining('nothing was restored') });
    expect(await textOf(space.id)).toBe('Only here\n');
  });

  it.each(kinds.slice(0, 2))('reaches versions of %s from before and during its time in the archive', async (_kind, create) => {
    const id = await create();
    const original = await textOf(id);
    await commitNow(app.workspace);
    const completed = (await completeSpace(space, {}))!;
    const archived = original.replace('Second', 'Changed while completed');
    await call('canvas:close', id, archived, original);
    await commitNow(app.workspace);
    await reopenSpace(completed, {}, 'unarchived');
    await commitNow(app.workspace);

    const { commits } = await call('canvas:history', id);
    expect(await Promise.all(commits.map(async ({ sha }: { sha: string }) => (await call('canvas:preview-version', id, sha)).content)))
      .toEqual([archived, original]);
    expect(await call('canvas:restore', id, commits[1].sha)).toEqual({ success: true });
    expect(await textOf(id)).toBe(original);
  });
});

describe('adding files', () => {
  const upload = (id: string, bytes = 3) => call('canvas:paste-file', id, 'a photo.png', new Uint8Array(bytes).fill(7));

  it.each(kinds.slice(0, 3))('puts them next to %s', async (_kind, create) => {
    const id = await create();
    expect(await upload(id)).toMatchObject({ relativePath: 'uploads/a photo.png' });
    expect(await call('canvas:read-file', id, 'uploads/a%20photo.png')).toEqual({ data: [7, 7, 7], mimeType: 'image/png' });
    expect(await upload(id)).toMatchObject({ relativePath: 'uploads/a photo (1).png' });
  });

  it('leaves a completed space in the archive, with its canvas', async () => {
    const text = (await call('canvas:read', space.id)).content;
    const completed = (await completeSpace(space, {}))!;
    expect(await upload(space.id)).toMatchObject({ relativePath: 'uploads/a photo.png' });
    expect(fs.existsSync(path.join(app.workspace, space.folder!))).toBe(false);
    expect(await call('canvas:read', space.id)).toEqual({ content: text });

    await reopenSpace(completed, {}, 'unarchived');
    expect(await call('canvas:read', space.id)).toEqual({ content: text });
    expect(await call('canvas:read-file', space.id, 'uploads/a photo.png')).toMatchObject({ data: [7, 7, 7] });
  });

  it('takes 25 MB, and says why it refuses more', async () => {
    const size = 25 * 1024 * 1024;
    await call('canvas:read', space.id);
    expect(await upload(space.id, size)).toMatchObject({ relativePath: 'uploads/a photo.png' });
    expect(fs.statSync(path.join(app.workspace, space.folder!, 'uploads', 'a photo.png')).size).toBe(size);
    expect(await upload(space.id, size + 1)).toMatchObject({ error: expect.stringContaining('25 MB') });
    expect(await upload('__skill__missing')).toMatchObject({ error: 'This skill was deleted.' });
  });
});
