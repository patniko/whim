import * as path from 'path';
import { realpath } from 'fs/promises';
import { pathToFileURL } from 'url';
import { PAGE_POLICY } from './page-policy';
import { isPathInside } from './path-inside';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.png': 'image/png', '.svg': 'image/svg+xml',
};

/** Answer a request for one of whim's own pages, or what they load. */
export async function serveAppRequest(
  request: Request, rendererRoot: string, fetchFile: (url: string) => Promise<Response>,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname !== 'app' || url.port || !['GET', 'HEAD'].includes(request.method)) {
    return new Response('Forbidden', { status: 403 });
  }
  const base = '/renderer/';
  if (!url.pathname.startsWith(base)) return new Response('Not found', { status: 404 });
  let relative: string;
  try { relative = decodeURIComponent(url.pathname.slice(base.length)); }
  catch { return new Response('Invalid path', { status: 400 }); }
  try {
    const resolvedRoot = await realpath(rendererRoot);
    const file = await realpath(path.resolve(rendererRoot, relative));
    if (!isPathInside(resolvedRoot, file)) return new Response('Forbidden', { status: 403 });
    const response = await fetchFile(pathToFileURL(file).href);
    const headers = new Headers(response.headers);
    headers.set('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Content-Security-Policy', PAGE_POLICY.join('; '));
    return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Response('Not found', { status: 404 });
    throw error;
  }
}
