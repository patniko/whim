import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const notified: any[] = [];
vi.mock('../notify', () => ({
  notifyAllWindows: (channel: string, payload: any) => { notified.push({ channel, payload }); },
}));

const writes: string[] = [];
vi.mock('../storage', async () => ({
  ...(await import('../workspace')),
  ...(await import('../services/skill-schedule-store')),
  ...(await import('./artifact-store')),
  documentMatches: (await import('../storage-documents')).documentMatches,
  readDocument: (await import('../storage-documents')).readDocument,
  writeDocument: async (input: import('../storage-documents').DocumentWrite) => {
    (await import('../storage-documents')).writeDocument(input);
    writes.push(input.content);
  },
  getStorageGeneration: () => 0,
  withWorkspaceContext: (run: () => unknown) => run(),
  withStorageGeneration: (_generation: number, run: () => unknown) => run(),
}));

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
  let workspaceRoot: string;

  beforeEach(() => {
    notified.length = 0;
    writes.length = 0;
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-linkback-'));
  });

  afterEach(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  function makeSpace(folder: string, content = '# Notes\n'): string {
    const dir = path.join(workspaceRoot, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'canvas.md'), content);
    return dir;
  }

  it('writes the link into the space document and tells every open editor', async () => {
    const dir = makeSpace('space-w');

    await linkArtifactIntoDocument({ workspaceRoot, spaceId: 'space-w', folder: 'space-w', link });

    const content = fs.readFileSync(path.join(dir, 'canvas.md'), 'utf-8');
    expect(content).toContain('whim://artifact/space-1/comment-7');
    expect(notified).toEqual([{ channel: 'canvas:content-updated', payload: { spaceId: 'space-w', content } }]);
  });

  it('does not rewrite the document when the link is already there', async () => {
    makeSpace('space-x');
    await linkArtifactIntoDocument({ workspaceRoot, spaceId: 'space-x', folder: 'space-x', link });
    await linkArtifactIntoDocument({ workspaceRoot, spaceId: 'space-x', folder: 'space-x', link });

    expect(writes).toHaveLength(1);
  });

  it('links in the text even when a reply in the comments already does, and leaves the comments alone', async () => {
    const before = {
      properties: '---\n# mine\ntitle: Notes\n---\n', body: '# Notes',
      threads: [{ id: 't1', quote: 'Notes', anchor: {}, comments: [{ body: buildArtifactLinkLine(link), updatedAt: '2026-01-01T00:00:00.000Z' }] }],
    };
    const dir = makeSpace('space-c', joinCanvasDocument(before));

    await linkArtifactIntoDocument({ workspaceRoot, spaceId: 'space-c', folder: 'space-c', link });

    expect(splitCanvasDocument(fs.readFileSync(path.join(dir, 'canvas.md'), 'utf-8')))
      .toEqual({ ...before, body: `# Notes\n\n${REPORTS_HEADING}\n\n${buildArtifactLinkLine(link)}` });
  });

  it('keeps writing the user did while the agent was working', async () => {
    const dir = makeSpace('space-y', '# Notes\n');
    (await linkArtifactIntoDocument({ workspaceRoot, spaceId: 'space-y', folder: 'space-y', link }));
    fs.appendFileSync(path.join(dir, 'canvas.md'), '\nA thought I had meanwhile.\n');

    (await linkArtifactIntoDocument({
      workspaceRoot,
      spaceId: 'space-y',
      folder: 'space-y',
      link: { ...link, artifactId: 'comment-8', title: 'Pricing' },
    }));

    const content = fs.readFileSync(path.join(dir, 'canvas.md'), 'utf-8');
    expect(content).toContain('A thought I had meanwhile.');
    expect(content).toContain('comment-8');
  });

  it('links into the child page the comment was left on, and tells the open editor', async () => {
    const dir = makeSpace('space-z');
    fs.writeFileSync(path.join(dir, 'research.md'), '# Research\n');

    await linkArtifactIntoDocument({ workspaceRoot, spaceId: 'space-z', folder: 'space-z', pageName: 'research', link });

    const content = fs.readFileSync(path.join(dir, 'research.md'), 'utf-8');
    expect(content).toContain('comment-7');
    expect(notified).toEqual([{ channel: 'canvas:content-updated', payload: { spaceId: '__page__space-z/research', content } }]);
  });

  it('rejects publication when the originating page cannot be linked', async () => {
    await expect(linkArtifactIntoDocument({
      workspaceRoot,
      spaceId: 'missing',
      folder: 'missing',
      pageName: 'nope',
      link,
    })).rejects.toThrow();
  });
});
