/**
 * Turns a canvas into a file to share: Markdown, PDF or Word. It works from
 * what is on disk, so whoever asks saves the canvas first.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { app, BrowserWindow, net } from 'electron';
import HTMLtoDOCX from 'html-to-docx';
import { parseHTML } from 'linkedom';
import { marked } from 'marked';
import { writeFileAtomic } from './atomic-file';
import { getConfigValue } from './config';
import { isPathInside } from './path-inside';
import { getSpace, isInitialized, readCanvas, readPage } from './storage';
import { isWorkspaceMdFile } from './window-manager';
import { withTimeout } from './with-timeout';
import { getMimeType, resolveSpaceFolder } from './workspace';
import { splitCanvasDocument } from '../shared/canvas-document';
import type { ExportFormat } from '../shared/types';

const FORMATS: ExportFormat[] = ['pdf', 'docx', 'md'];
const LOAD_LIMIT_MS = 15_000;
const PRINT_LIMIT_MS = 60_000;
const IMAGE_LIMIT_MS = 10_000;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

/** An error whose message is meant for the user. */
class ExportError extends Error {}

interface LoadedCanvas {
  title: string;
  /** What the user wrote, without its properties and comment threads. */
  body: string;
  /** Folder that relative image paths start from. */
  baseDir: string;
  workspace: string;
}

/** Read the document behind a canvas id: a space, one of its pages, or a workspace file. */
async function loadCanvasForExport(id: string): Promise<LoadedCanvas> {
  const workspace = getConfigValue('workspace');
  if (!workspace || !isInitialized()) throw new ExportError('Open a workspace first.');

  if (id.startsWith('__file__')) {
    const filePath = decodeURIComponent(id.slice('__file__'.length));
    if (!isWorkspaceMdFile(filePath)) throw new ExportError('This file is no longer in the workspace.');
    return {
      title: path.basename(filePath, path.extname(filePath)),
      body: splitCanvasDocument(await fs.promises.readFile(filePath, 'utf-8')).body,
      baseDir: path.dirname(filePath), workspace,
    };
  }

  const [spaceId, page] = /^__page__([^/]+)\/(.+)$/s.exec(id)?.slice(1) ?? [id];
  const space = await getSpace(spaceId);
  if (!space?.folder) throw new ExportError('This canvas has no content yet.');
  const baseDir = resolveSpaceFolder(workspace, space.folder);
  if (page) {
    const name = decodeURIComponent(page);
    const result = await readPage(workspace, space.folder, name);
    if ('error' in result) throw new ExportError('This page could not be found.');
    return { title: name.replace(/\.md$/i, ''), body: splitCanvasDocument(result.content).body, baseDir, workspace };
  }
  return {
    title: space.description.trim().split('\n')[0],
    body: splitCanvasDocument(await readCanvas(workspace, space.folder)).body,
    baseDir, workspace,
  };
}

// ── File names ──────────────────────────────────────────

/** Names Windows keeps for itself, whatever the extension. */
const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/;

/** A file name for a title, in whatever script it's written, that every system accepts. */
function fileNameFor(title: string): string {
  const words = title.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-');
  let name = '';
  // File systems limit names by bytes, and one letter can take four.
  for (const character of words.replace(/^-+/, '')) {
    if (Buffer.byteLength(name + character) > 120) break;
    name += character;
  }
  name = name.replace(/-+$/, '');
  return !name || RESERVED_NAME.test(name) ? `canvas${name && `-${name}`}` : name;
}

/** Short and always the same for one canvas. */
function canvasMark(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 8);
}

const MAX_REMEMBERED_EXPORTS = 500;

/** Which canvas each exported file came from, so that exporting again replaces that file and no other. */
function readExports(): Record<string, string> {
  try {
    const exports: unknown = JSON.parse(fs.readFileSync(exportsFile(), 'utf-8'));
    return exports && typeof exports === 'object' ? exports as Record<string, string> : {};
  } catch {
    return {}; // Nothing was exported yet.
  }
}

function exportsFile(): string {
  return path.join(app.getPath('userData'), 'exports.json');
}

/** Where to save a canvas in a folder the user chose: under its title, unless that is another file's name. */
function placeInFolder(folder: string, id: string, name: string, format: ExportFormat): string {
  const exports = readExports();
  let target = path.join(folder, `${name}.${format}`);
  if (fs.existsSync(target) && exports[target] !== id) target = path.join(folder, `${name}-${canvasMark(id)}.${format}`);
  const { [target]: _previous, ...others } = exports;
  writeFileAtomic(exportsFile(), JSON.stringify(
    Object.fromEntries([...Object.entries(others), [target, id]].slice(-MAX_REMEMBERED_EXPORTS)), null, 2,
  ));
  return target;
}

// ── Rendering ───────────────────────────────────────────

const PRINT_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 12pt;
    line-height: 1.6;
    color: #1a1a1a;
  }
  .whim-export { max-width: 720px; margin: 0 auto; padding: 32px; }
  h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.4em 0 0.5em; font-weight: 600; }
  h1 { font-size: 1.9em; } h2 { font-size: 1.5em; } h3 { font-size: 1.25em; }
  p { margin: 0.6em 0; }
  a { color: #2563eb; text-decoration: none; }
  ul, ol { padding-left: 1.5em; margin: 0.6em 0; }
  li { margin: 0.2em 0; }
  li:has(> input, > p:first-child > input) { list-style: none; }
  li input { margin: 0 0.4em 0 -1.4em; vertical-align: -1px; }
  blockquote {
    margin: 0.8em 0; padding: 0.2em 1em;
    border-left: 3px solid #d1d5db; color: #4b5563;
  }
  code {
    font-family: "SF Mono", "Cascadia Code", Consolas, monospace;
    font-size: 0.9em; background: #f3f4f6;
    padding: 0.15em 0.35em; border-radius: 4px;
  }
  pre {
    background: #f6f8fa; padding: 12px 14px; border-radius: 8px;
    overflow-x: auto; line-height: 1.45;
  }
  pre code { background: none; padding: 0; }
  img { max-width: 100%; height: auto; }
  table { border-collapse: collapse; width: 100%; margin: 0.8em 0; }
  th, td { border: 1px solid #d1d5db; padding: 6px 10px; text-align: left; }
  th { background: #f3f4f6; }
  hr { border: none; border-top: 1px solid #e5e7eb; margin: 1.5em 0; }
  h1, h2, h3, h4, h5, h6 { break-after: avoid; }
  pre, blockquote, img, tr { break-inside: avoid; }
`;

/** A name with a plain `%` in it is not encoded, and can't be decoded either. */
function decodePath(src: string): string {
  try {
    return decodeURIComponent(src);
  } catch {
    return src;
  }
}

/** The image a canvas refers to as a data URI, or null when it can't be had. */
async function embedImage(src: string, { baseDir, workspace }: LoadedCanvas): Promise<string | null> {
  if (/^data:image\//i.test(src)) return src;
  let mime: string;
  let data: Buffer;
  if (/^https?:/i.test(src)) {
    const response = await net.fetch(src, { credentials: 'omit', signal: AbortSignal.timeout(IMAGE_LIMIT_MS) });
    if (!response.ok || Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) return null;
    mime = (response.headers.get('content-type') ?? '').split(';')[0].trim();
    data = Buffer.from(await response.arrayBuffer());
  } else {
    const named = src.startsWith('file:') ? fileURLToPath(src) : path.resolve(baseDir, decodePath(src));
    const file = await fs.promises.realpath(named);
    // A canvas can be written by an agent, and an export is meant to be sent to
    // others, so nothing from outside the workspace may end up in one.
    if (!isPathInside(await fs.promises.realpath(workspace), file)) return null;
    mime = getMimeType(file);
    if ((await fs.promises.stat(file)).size > MAX_IMAGE_BYTES) return null;
    data = await fs.promises.readFile(file);
  }
  if (!mime.startsWith('image/') || data.length > MAX_IMAGE_BYTES) return null;
  return `data:${mime};base64,${data.toString('base64')}`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

/** The canvas as a page of its own, with its images inside and nothing that loads or runs. */
async function renderCanvasHtml(canvas: LoadedCanvas, format: 'pdf' | 'docx'): Promise<string> {
  const { document } = parseHTML('<!doctype html><html><body><article class="whim-export"></article></body></html>');
  const article = document.querySelector('article')!;
  article.innerHTML = await marked.parse(canvas.body);
  for (const element of article.querySelectorAll('script, style, link, meta, base, iframe, object, embed, form')) element.remove();

  await Promise.all([...article.querySelectorAll('img')].map(async image => {
    const embedded = await embedImage(image.getAttribute('src') ?? '', canvas).catch(() => null);
    // Word reports a damaged file when it finds any other kind.
    if (embedded && (format === 'pdf' || /^data:image\/(png|jpeg);/i.test(embedded))) {
      image.setAttribute('src', embedded);
      image.removeAttribute('srcset');
    } else {
      image.replaceWith(document.createTextNode(image.getAttribute('alt') || 'Image not available'));
    }
  }));

  if (format === 'docx') {
    const texts = document.createTreeWalker(article, 4); // NodeFilter.SHOW_TEXT
    for (let text = texts.nextNode(); text; text = texts.nextNode()) text.textContent = wordText(text.textContent ?? '');
    // The converter drops line breaks in code, and checkboxes altogether.
    for (const code of article.querySelectorAll('pre')) {
      code.innerHTML = code.innerHTML.replace(/\n(?=(<\/code>)?$)/, '').replace(/\t/g, '    ').replace(/\n/g, '<br>');
    }
    for (const box of article.querySelectorAll('input[type="checkbox"]')) {
      box.replaceWith(document.createTextNode(box.hasAttribute('checked') ? '☑' : '☐'));
    }
  } else {
    // Greyed out, one can hardly be told from the other on paper.
    for (const box of article.querySelectorAll('input')) box.removeAttribute('disabled');
  }

  // The policy comes first, since it only covers what follows it.
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${escapeHtml(canvas.title)}</title>
<style>${PRINT_CSS}</style>
</head>
<body>${article.outerHTML}</body>
</html>`;
}

async function printToPdf(html: string): Promise<Buffer> {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'whim-export-'));
  const win = new BrowserWindow({
    show: false,
    webPreferences: { partition: 'whim-export', sandbox: true, javascript: false },
  });
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    const file = path.join(folder, 'canvas.html');
    await fs.promises.writeFile(file, html);
    await withTimeout(win.loadFile(file), LOAD_LIMIT_MS, 'The page took too long to load');
    return await withTimeout(win.webContents.printToPDF({ printBackground: true }), PRINT_LIMIT_MS, 'Printing took too long');
  } finally {
    win.destroy();
    await fs.promises.rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Text the way the Word converter needs it. It takes `&nbsp;` in a text for
 * markup, which Word can't read, and so are control characters, such as those
 * in terminal output.
 */
function wordText(text: string): string {
  return text.replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '').replace(/&/g, '&amp;');
}

async function convertToWord(html: string, title: string): Promise<Buffer> {
  return await HTMLtoDOCX(html, null, {
    // This one goes through XML twice.
    title: escapeHtml(wordText(title)),
    font: 'Calibri',
    footer: false,
    table: { row: { cantSplit: true } },
  }) as Buffer; // Only browsers get a Blob.
}

function describeError(error: unknown): string {
  if (error instanceof ExportError) return error.message;
  switch ((error as NodeJS.ErrnoException).code) {
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return "whim isn't allowed to save in that folder.";
    case 'EBUSY':
      return 'The file is open in another app. Close it there and try again.';
    case 'ENOSPC':
      return 'The disk is full. Free up some space and try again.';
    default:
      return 'The canvas could not be exported. Please try again.';
  }
}

/**
 * Save a canvas as a file of the given format, in `folder` or else in a
 * temporary place of its own.
 */
export async function buildExport(
  id: string, format: ExportFormat, folder?: string,
): Promise<{ path: string } | { error: string }> {
  try {
    if (!FORMATS.includes(format)) throw new ExportError("whim can't export to that format.");
    const canvas = await loadCanvasForExport(id);
    const content = format === 'md' ? canvas.body
      : format === 'pdf' ? await printToPdf(await renderCanvasHtml(canvas, format))
        : await convertToWord(await renderCanvasHtml(canvas, format), canvas.title);

    const name = fileNameFor(canvas.title);
    const temporary = path.join(os.tmpdir(), 'whim-share', canvasMark(id));
    if (!folder) await fs.promises.mkdir(temporary, { recursive: true });
    const target = folder ? placeInFolder(folder, id, name, format) : path.join(temporary, `${name}.${format}`);
    await fs.promises.writeFile(target, content);
    return { path: target };
  } catch (error) {
    console.error('[export] Failed:', error);
    return { error: describeError(error) };
  }
}
