import * as fs from 'fs';
import * as path from 'path';
import { prepareSpaceFolder } from '../storage';
import { resolvePagePath } from '../workspace';

export interface CommentLaunchTarget {
  launchSpaceId: string;
  realSpaceId: string;
  folder: string;
  documentPath?: string;
  documentDisplayName?: string;
  documentLabel?: string;
}

/** Split a synthetic page id back into the space it belongs to and its page. */
export function parseSyntheticPageId(spaceId: string): { realSpaceId: string; pageName: string } | null {
  if (!spaceId.startsWith('__page__')) return null;
  const rest = spaceId.slice('__page__'.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) return null;
  try {
    return {
      realSpaceId: rest.slice(0, slashIdx),
      pageName: decodeURIComponent(rest.slice(slashIdx + 1)),
    };
  } catch {
    return null;
  }
}

/** The canvas or page an agent mentioned in a comment works on. */
export async function resolveCommentLaunchTarget(documentId: string, workspace: string): Promise<CommentLaunchTarget | { error: string }> {
  const page = parseSyntheticPageId(documentId);
  const realSpaceId = page?.realSpaceId ?? documentId;
  const folder = await prepareSpaceFolder(workspace, realSpaceId);
  if (!folder) return { error: 'space_not_found' };
  if (!page) return { launchSpaceId: documentId, realSpaceId, folder };

  const resolved = resolvePagePath(workspace, folder, page.pageName);
  if ('error' in resolved || !fs.existsSync(resolved.path)) return { error: 'page_not_found' };
  return {
    launchSpaceId: documentId,
    realSpaceId,
    folder,
    documentPath: resolved.path,
    documentDisplayName: path.basename(resolved.path),
    documentLabel: 'child page document',
  };
}
