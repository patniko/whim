import React, { lazy, Suspense, useMemo } from 'react';
import type { Components } from 'react-markdown';
import { FeatureBoundary } from '../renderer/FeatureBoundary';
import { fileId, pageId } from './lib/document-id';
import { useWhim } from './whim';

const Markdown = lazy(() => import('./markdown'));

const WEB_RE = /^(https?|mailto):/i;
const MARKDOWN_RE = /\.md(#.*)?$/i;
const AUDIO_RE = /\.(webm|m4a|mp3|wav|ogg|aac|flac)$/i;
const VIDEO_RE = /\.(mp4|mov)$/i;

/** Whether an address is a path next to the document, rather than on the web or within the page. */
const isRelative = (url: string) => !/^([a-z][a-z\d+.-]*:|\/|\\|#)/i.test(url);

/** Addresses in Markdown are percent-encoded, while whim looks for the file's real name. */
function attachmentUrl(documentId: string, address: string): string {
  let path = address;
  try { path = decodeURIComponent(address); } catch { /* the name has a real % in it */ }
  return `/api/attachment?${new URLSearchParams({ spaceId: documentId, path })}`;
}

/**
 * Formatted Markdown. `documentId` says which canvas its links and pictures are
 * relative to. In an agent's `answer`, pictures from the web are only offered:
 * loading one could give away what the agent knows.
 */
export function RichText({ text, documentId, answer }: { text: string; documentId?: string; answer?: boolean }) {
  const { client, notify, openCanvas } = useWhim();

  const components = useMemo<Components>(() => {
    const openInWhim = async (href: string) => {
      const [, kind, target = ''] = /^whim:\/\/(\w+)\/(.*)$/.exec(href) ?? [];
      if (kind) {
        const [spaceId, page = ''] = target.split('/').map(decodeURIComponent);
        if (kind === 'space') openCanvas(spaceId);
        else if (kind === 'page') openCanvas(pageId(spaceId, page));
        else notify('Reports open in the desktop app.');
        return;
      }
      const link = await client.invoke('canvas:resolve-link', documentId!, href);
      if (link.kind !== 'canvas') return notify('This link does not lead to a canvas.');
      openCanvas(fileId(link.filePath), link.filePath.split(/[\\/]/).pop()?.replace(MARKDOWN_RE, ''));
    };

    return {
      a: ({ href = '', children }) => {
        if (href.startsWith('whim://') || (documentId && !WEB_RE.test(href) && MARKDOWN_RE.test(href))) {
          return <a href={href} onClick={(event) => {
            event.preventDefault();
            openInWhim(href).catch((error) => {
              console.warn('[web] Link could not be opened:', error);
              notify('Could not open this link. Try again.');
            });
          }}>{children}</a>;
        }
        const relative = documentId && isRelative(href);
        if (!relative && !WEB_RE.test(href)) return <>{children}</>;
        const url = relative ? attachmentUrl(documentId, href) : href;
        if (relative && AUDIO_RE.test(href)) return <>{children} <audio controls preload="none" src={url} /></>;
        if (relative && VIDEO_RE.test(href)) return <>{children} <video controls playsInline preload="metadata" src={url} /></>;
        return <a href={url} target="_blank" rel="noopener noreferrer">{children}</a>;
      },
      img: ({ src, alt = '' }) => {
        if (typeof src !== 'string' || !src) return <>{alt}</>;
        const relative = isRelative(src);
        if (answer && !relative) return WEB_RE.test(src) ? <a href={src} target="_blank" rel="noopener noreferrer">{alt || src}</a> : <>{alt}</>;
        return <img src={documentId && relative ? attachmentUrl(documentId, src) : src} alt={alt} loading="lazy" />;
      },
    };
  }, [answer, client, documentId, notify, openCanvas]);

  return (
    <div className="markdown">
      <FeatureBoundary fallback={<pre>{text}</pre>}>
        <Suspense fallback={<pre>{text}</pre>}><Markdown components={components}>{text}</Markdown></Suspense>
      </FeatureBoundary>
    </div>
  );
}
