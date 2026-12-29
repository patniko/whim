import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const app = vi.hoisted(() => ({ workspace: '', sent: [] as unknown[][] }));
vi.mock('worker_threads', async original =>
  (await import('../fixtures/real-workers.mjs')).withRealWorkers(await original()));
vi.mock('../notify', () => ({ notifyAllWindows: (...event: unknown[]) => { app.sent.push(event); } }));

import { removeFolder } from '../fixtures/real-workers.mjs';
import { closeDatabase, createPage, createSpace, initDatabase, prepareSpaceFolder } from '../storage';
import { getDbPath, getLogRoot, initWorkspace } from '../workspace';
import type { Space } from '../../shared/types';
import { joinCanvasDocument, splitCanvasDocument } from '../../shared/canvas-document';
import {
  REPORTS_HEADING,
  buildArtifactLinkUrl,
  buildArtifactLinkLine,
  upsertArtifactLink,
  linkArtifactIntoDocument,
} from './artifact-linkback';

const link = { spaceId: 'space-1', artifactId: 'comment-7', title: 'Q3 churn', status: '3 drivers' };

describe('upsertArtifactLink', () => {
  it('starts a Reports section in a document that has none', () => {
    const result = upsertArtifactLink('# Notes\n\nSome writing.\n', link);

    expect(result).toContain(REPORTS_HEADING);
    expect(result).toContain(buildArtifactLinkUrl('space-1', 'comment-7'));
  });

  it('produces a link the canvas can route, with the status alongside it', () => {
    expect(buildArtifactLinkLine(link)).toBe('- [Q3 churn](whim://artifact/space-1/comment-7) — 3 drivers');
  });

  it('adds to the existing section rather than starting a second one', () => {
    const first = upsertArtifactLink('# Notes\n', link);
    const second = upsertArtifactLink(first, { ...link, artifactId: 'comment-8', title: 'Pricing' });

    expect(second.match(/## Reports/g)).toHaveLength(1);
    expect(second).toContain('comment-7');
    expect(second).toContain('comment-8');
  });

  it('refreshes a report in place, so a rerun does not stack duplicate links', () => {
    const first = upsertArtifactLink('# Notes\n', link);
    const second = upsertArtifactLink(first, { ...link, title: 'Q3 churn (updated)', status: '4 drivers' });

    expect(second.match(/comment-7/g)).toHaveLength(1);
    expect(second).toContain('Q3 churn (updated)');
    expect(second).not.toContain('3 drivers');
  });

  it('is a no-op when nothing about the report changed', () => {
    const first = upsertArtifactLink('# Notes\n', link);
    expect(upsertArtifactLink(first, link)).toBe(first);
  });

  it('tells reports with similar ids apart', () => {
    const doc = upsertArtifactLink('# Notes\n', { ...link, artifactId: 'comment-71', title: 'Other' });
    const result = upsertArtifactLink(doc, link);
    expect(result).toContain('- [Other](whim://artifact/space-1/comment-71)');
    expect(result).toContain('- [Q3 churn](whim://artifact/space-1/comment-7)');
  });

  it('keeps the bullet the editor uses, and a sentence the user moved the link into', () => {
    const url = buildArtifactLinkUrl('space-1', 'comment-7');
    expect(upsertArtifactLink(`* [Old](${url}) — 1 driver\n`, link)).toBe(`* [Q3 churn](${url}) — 3 drivers\n`);
    const sentence = `Dana, see [the churn report](${url}) before Friday.\n`;
    expect(upsertArtifactLink(sentence, link)).toBe(sentence);
  });

  it('leaves the user\'s own prose under the heading alone', () => {
    const doc = `# Notes\n\n${REPORTS_HEADING}\n\nI keep the good ones here.\n`;
    const result = upsertArtifactLink(doc, link);

    expect(result).toContain('I keep the good ones here.');
    expect(result.indexOf('I keep the good ones here.')).toBeLessThan(result.indexOf('comment-7'));
  });

  it('does not stop at a later heading, which belongs to another section', () => {
    const doc = `${REPORTS_HEADING}\n\n- existing\n\n## Later\n\nOther content.\n`;
    const result = upsertArtifactLink(doc, link);

    expect(result.indexOf('comment-7')).toBeLessThan(result.indexOf('## Later'));
  });

  it('escapes a title that would otherwise break out of the link label', () => {
    const line = buildArtifactLinkLine({ ...link, title: 'Costs [Q3](evil)' });
    expect(line).toBe('- [Costs \\[Q3\\](evil)](whim://artifact/space-1/comment-7) — 3 drivers');
  });

  it('handles an empty document without leading blank lines', () => {
    expect(upsertArtifactLink('', link)).toBe(
      `${REPORTS_HEADING}\n\n- [Q3 churn](whim://artifact/space-1/comment-7) — 3 drivers\n`,
    );
  });
});

describe('linkArtifactIntoDocument', () => {
  let space: Space;
  const file = (name: string) => path.join(app.workspace, space.folder!, name);
  const linkInto = (params: { spaceId?: string; pageName?: string } = {}) =>
    linkArtifactIntoDocument({ workspaceRoot: app.workspace, folder: space.folder!, spaceId: space.id, link, ...params });

  beforeEach(async () => {
    app.workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-linkback-'));
    initWorkspace(app.workspace);
    await initDatabase(getDbPath(app.workspace), getLogRoot(app.workspace));
    space = await createSpace({ body: '# Notes' });
    await prepareSpaceFolder(app.workspace, space.id);
    app.sent.length = 0;
  });
  afterEach(async () => {
    await closeDatabase();
    removeFolder(app.workspace);
  });

  it('adds the link to what the user wrote meanwhile, once, and tells every open editor', async () => {
    fs.appendFileSync(file('canvas.md'), '\nA thought I had meanwhile.\n');
    await linkInto();
    const content = fs.readFileSync(file('canvas.md'), 'utf8');
    expect(content).toContain('A thought I had meanwhile.');
    expect(content).toContain('whim://artifact/space-1/comment-7');
    await linkInto();
    expect(fs.readFileSync(file('canvas.md'), 'utf8')).toBe(content);
    expect(app.sent).toEqual([['canvas:content-updated', { spaceId: space.id, content }]]);
  });

  it('links in the text even when a reply in the comments already does, and leaves the comments alone', async () => {
    const before = {
      properties: '---\n# mine\ntitle: Notes\n---\n', body: '# Notes',
      threads: [{ id: 't1', quote: 'Notes', anchor: {}, comments: [{ body: buildArtifactLinkLine(link), updatedAt: '2026-01-01T00:00:00.000Z' }] }],
    };
    fs.writeFileSync(file('canvas.md'), joinCanvasDocument(before));
    await linkInto();
    expect(splitCanvasDocument(fs.readFileSync(file('canvas.md'), 'utf-8')))
      .toEqual({ ...before, body: `# Notes\n\n${REPORTS_HEADING}\n\n${buildArtifactLinkLine(link)}` });
  });

  it('links into the child page the comment was left on, and tells the open editor', async () => {
    await createPage(app.workspace, space.folder!, 'Research');
    await linkInto({ pageName: 'research' });
    const content = fs.readFileSync(file('research.md'), 'utf8');
    expect(content).toContain('comment-7');
    expect(app.sent).toEqual([['canvas:content-updated', { spaceId: `__page__${space.id}/research`, content }]]);
  });

  it('rejects publication when the document is gone', async () => {
    await expect(linkInto({ pageName: 'nope' })).rejects.toThrow();
    await expect(linkInto({ spaceId: 'missing' })).rejects.toThrow('This space no longer exists.');
    expect(fs.existsSync(file('nope.md'))).toBe(false);
  });
});
