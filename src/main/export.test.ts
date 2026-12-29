import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  root: '',
  spaces: {} as Record<string, { folder: string | null; description: string }>,
  /** The page that was last printed, and the window that did it. */
  printed: null as { html: string; preferences: Electron.WebPreferences } | null,
  load: async () => {},
  fetch: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => path.join(world.root, 'user-data') },
  net: { fetch: world.fetch },
  BrowserWindow: class {
    webContents = { setWindowOpenHandler: () => {}, on: () => {}, printToPDF: async () => Buffer.from('%PDF') };
    constructor(private options: { webPreferences: Electron.WebPreferences }) {}
    async loadFile(file: string) {
      world.printed = { html: fs.readFileSync(file, 'utf-8'), preferences: this.options.webPreferences };
      await world.load();
    }
    destroy() {}
  },
}));
vi.mock('./config', () => ({ getConfigValue: () => path.join(world.root, 'work') }));
vi.mock('./window-manager', () => ({ isWorkspaceMdFile: (file: string) => fs.existsSync(file) }));
vi.mock('./storage', async () => {
  const { readCanvas, readPage } = await vi.importActual<typeof import('./workspace')>('./workspace');
  return { isInitialized: () => true, getSpace: async (id: string) => world.spaces[id] ?? null, readCanvas, readPage };
});
import { buildExport } from './export';
import { joinComments } from '../shared/canvas-document';

const JSZip = createRequire(createRequire(import.meta.url).resolve('html-to-docx'))('jszip');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let shared: string;
beforeEach(() => {
  world.root = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-export-test-'));
  shared = path.join(world.root, 'shared');
  for (const dir of ['user-data', 'work', 'shared']) fs.mkdirSync(path.join(world.root, dir));
  Object.assign(world, { spaces: {}, printed: null, load: async () => {} });
  world.fetch.mockReset().mockRejectedValue(new Error('Offline'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => fs.rmSync(world.root, { recursive: true, force: true }));

function space(id: string, description: string, content = 'Text'): string {
  world.spaces[id] = { folder: id, description };
  const folder = path.join(world.root, 'work', id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'canvas.md'), content);
  return folder;
}

async function exported(id: string, format: 'md' | 'pdf' | 'docx' = 'md'): Promise<string> {
  const result = await buildExport(id, format, shared);
  if ('error' in result) throw new Error(result.error);
  return result.path;
}

/** The text with a discussion about it, as whim stores them. */
const discussed = (body: string) => joinComments(body, [{
  id: 'c1', quote: 'text', anchor: {}, comments: [{ body: 'Too expensive?', updatedAt: '2026-01-01T00:00:00Z' }],
}]);

it('exports what the user wrote, without properties or comments', async () => {
  const folder = space('s1', 'Plan', discussed('---\nskill: weekly\n---\n# Plan\n\nThe text.'));
  expect(fs.readFileSync(path.join(folder, 'canvas.md'), 'utf-8')).toContain('Too expensive?');
  fs.writeFileSync(path.join(folder, 'details.md'), discussed('Details'));
  expect(fs.readFileSync(await exported('s1'), 'utf-8').trim()).toBe('# Plan\n\nThe text.');
  expect(fs.readFileSync(await exported('__page__s1/details'), 'utf-8').trim()).toBe('Details');

  const file = path.join(world.root, 'work', '100% done.md');
  fs.writeFileSync(file, discussed('Loose file'));
  const target = await exported(`__file__${encodeURIComponent(file)}`);
  expect(path.basename(target)).toBe('100-done.md');
  expect(fs.readFileSync(target, 'utf-8').trim()).toBe('Loose file');
});

describe('file names', () => {
  it.each([
    ['Q3 plan (v2)!', 'q3-plan-v2'], ['日本語の計画', '日本語の計画'], ['Проект «Альфа»', 'проект-альфа'],
    ['  ../../etc/passwd', 'etc-passwd'], ['🚀', 'canvas'], ['CON', 'canvas-con'],
  ])('turns %s into %s', async (title, name) => {
    space('s1', title);
    expect(path.basename(await exported('s1'))).toBe(`${name}.md`);
  });

  it('are short enough for every system', async () => {
    space('s1', '計'.repeat(300));
    expect(Buffer.byteLength(path.basename(await exported('s1')))).toBeLessThan(200);
  });

  it('never belong to another canvas or to a file whim did not make', async () => {
    fs.writeFileSync(path.join(shared, 'plan.md'), 'Not from whim');
    space('s1', 'Plan', 'First');
    space('s2', 'Plan', 'Second');
    const [first, second] = [await exported('s1'), await exported('s2')];
    space('s1', 'Plan', 'First, changed');
    expect(await exported('s1')).toBe(first);
    expect([path.join(shared, 'plan.md'), first, second].map(file => fs.readFileSync(file, 'utf-8')))
      .toEqual(['Not from whim', 'First, changed', 'Second']);
  });
});

describe('PDF', () => {
  it('prints a page in which nothing can run or load', async () => {
    space('s1', '</title><img src=https://example.com/>', [
      '<script>steal()</script>', '<img src="x.png" onerror="steal()" alt="Diagram">', '<iframe src="https://example.com"></iframe>',
      '<style>@import "https://example.com/a.css"</style>', '- [x] Done',
    ].join('\n\n'));
    await exported('s1', 'pdf');
    const { html, preferences } = world.printed!;
    expect(preferences).toEqual({ partition: 'whim-export', sandbox: true, javascript: false });
    expect(html).toContain(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"`);
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<title>'));
    expect(html).toContain('<title>&lt;/title>&lt;img src=https://example.com/></title>');
    expect(html.slice(html.indexOf('</title>'))).not.toMatch(/steal|iframe|example\.com/);
    expect(html).toContain('Diagram');
    expect(html).toMatch(/^<!doctype html>/i);
  });

  it('includes images from the workspace and the web, but never other files on this computer', async () => {
    const folder = space('s1', 'Images', [
      '![Local](images/a%20b.png)', '![Percent](100%.png)', '![Web](https://example.com/photo)', '![Missing](gone.png)', '![Secret](../../secret.png)', '![Page](https://example.com/page)',
    ].join('\n\n'));
    fs.mkdirSync(path.join(folder, 'images'));
    for (const file of [path.join(folder, 'images', 'a b.png'), path.join(folder, '100%.png'), path.join(world.root, 'secret.png')]) fs.writeFileSync(file, PNG);
    world.fetch.mockImplementation(async (url: string) => url.endsWith('photo')
      ? new Response(PNG, { headers: { 'content-type': 'image/png' } })
      : new Response('<html>', { headers: { 'content-type': 'text/html' } }));
    await exported('s1', 'pdf');
    const { html } = world.printed!;
    expect([...html.matchAll(/<img[^>]*alt="(\w+)"/g)].map(([, alt]) => alt).sort()).toEqual(['Local', 'Percent', 'Web']);
    expect(html).not.toMatch(/src="(?!data:image\/png;base64,)/);
    for (const text of ['Missing', 'Secret', 'Page']) expect(html).toContain(`<p>${text}</p>`);
  });

  it('gives up on a page that never finishes loading', async () => {
    space('s1', 'Slow');
    world.load = () => new Promise(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = buildExport('s1', 'pdf', shared);
      await vi.waitFor(() => { expect(world.printed).not.toBeNull(); });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await result).toEqual({ error: 'The canvas could not be exported. Please try again.' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Word', () => {
  /** What Word shows, with `⏎` for a line break inside a paragraph. */
  async function read(id: string): Promise<{ paragraphs: string[]; xml: string; images: number }> {
    const zip = await JSZip.loadAsync(fs.readFileSync(await exported(id, 'docx')));
    const parts = await Promise.all(Object.keys(zip.files).filter(name => /\.(xml|rels)$/.test(name)).map(name => zip.file(name).async('string')));
    const body: string = await zip.file('word/document.xml').async('string');
    const decode = (text: string) => text.replace(/&(lt|gt|amp);/g, (_, name: 'lt' | 'gt' | 'amp') => ({ lt: '<', gt: '>', amp: '&' })[name]);
    const paragraphs = [...body.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map(([paragraph]) => (
      [...paragraph.matchAll(/<w:br[ /][^>]*>|<w:t[ >][^<]*/g)].map(([run]) => (run.startsWith('<w:br') ? '⏎' : decode(run.slice(run.indexOf('>') + 1)))).join('')
    ));
    return { paragraphs: paragraphs.filter(text => text.trim()), xml: parts.join('\n'), images: Object.keys(zip.files).filter(name => name.startsWith('word/media/image')).length };
  }

  it('keeps line breaks and indentation in code, and ticked boxes', async () => {
    space('s1', 'Code', '```js\nif (a) {\n    return 1;\n\n\tdone();\n}\n```\n\n- [x] Done\n- [ ] Open\n');
    expect((await read('s1')).paragraphs).toEqual(['if (a) {⏎    return 1;⏎⏎    done();⏎}', '☑ Done', '☐ Open']);
  });

  // Word refuses the whole file when its XML has an entity or character it doesn't know.
  it('can be opened whatever is in the title or the text', async () => {
    space('s1', 'List<T> &nbsp; Q&A \u0007', 'R&D; `&nbsp;` and `&lt;b>`\n\nbell \u0007 and \u001b[31mred');
    const { paragraphs, xml } = await read('s1');
    expect(paragraphs).toEqual(['R&D; &nbsp; and &lt;b>', 'bell and [31mred']);
    expect(xml).toContain('<dc:title>List&lt;T&gt; &amp;nbsp; Q&amp;A </dc:title>');
    expect(xml).not.toMatch(/&(?!(amp|lt|gt|quot|apos|#\d+);)/);
    // eslint-disable-next-line no-control-regex
    expect(xml).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
  });

  it('includes the images Word can show, and the description of the others', async () => {
    const folder = space('s1', 'Images', '![Chart](chart.png)\n\n![Missing](gone.png)\n\n![Logo](logo.svg)');
    fs.writeFileSync(path.join(folder, 'chart.png'), PNG);
    fs.writeFileSync(path.join(folder, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const { paragraphs, images } = await read('s1');
    expect(images).toBe(1);
    expect(paragraphs).toEqual(['Missing', 'Logo']);
  });
});

it('says what went wrong in plain words', async () => {
  expect(await buildExport('unknown', 'md', shared)).toEqual({ error: 'This canvas has no content yet.' });
  expect(await buildExport(`__file__${encodeURIComponent(path.join(world.root, 'gone.md'))}`, 'md', shared))
    .toEqual({ error: 'This file is no longer in the workspace.' });
  expect(await buildExport('s1', 'exe' as never, shared)).toEqual({ error: "whim can't export to that format." });
});
