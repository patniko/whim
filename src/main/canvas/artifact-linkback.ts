/**
 * Writing a published report back into the document that asked for it.
 *
 * A report the user cannot find is the same as no report. The space list grows
 * a chip and the tray lists it, but the user asked for this one from inside a
 * document — that document is where they will look for the answer, so the link
 * goes there.
 *
 * Whim writes the link rather than instructing the agent to, for the same
 * reason the canvas contract exists at all: an agent that publishes and then
 * forgets to link has produced output nobody sees, and that failure is
 * invisible from the outside. Doing it host-side makes it unconditional.
 */
import * as path from 'path';
import { joinCanvasDocument, splitCanvasDocument } from '../../shared/canvas-document';
import { resolvePagePath, resolveSpaceFolder } from '../workspace';
import { editDocument } from '../services/canvas-editor-state';

/** Heading of the section links are collected under. */
export const REPORTS_HEADING = '## Reports';

export interface ArtifactLink {
  spaceId: string;
  artifactId: string;
  title: string;
  status?: string;
}

/** The `whim://` URL that opens a report from a document. */
export function buildArtifactLinkUrl(spaceId: string, artifactId: string): string {
  return `whim://artifact/${encodeURIComponent(spaceId)}/${encodeURIComponent(artifactId)}`;
}

/** Escape the characters that would break out of a markdown link label. */
function escapeLinkText(text: string): string {
  return text.replace(/([[\]])/g, '\\$1').replace(/\r?\n/g, ' ').trim();
}

/** Render one report as a list item. */
export function buildArtifactLinkLine(link: ArtifactLink): string {
  const label = escapeLinkText(link.title) || 'Report';
  const suffix = link.status ? ` — ${escapeLinkText(link.status)}` : '';
  return `- [${label}](${buildArtifactLinkUrl(link.spaceId, link.artifactId)})${suffix}`;
}

/**
 * Insert or refresh a report's link in a document.
 *
 * Matching is on the URL, not the title: a refreshed report keeps its id and
 * changes its title, so matching on the label would leave the document
 * accumulating a line per run all pointing at the same report.
 */
export function upsertArtifactLink(document: string, link: ArtifactLink): string {
  const line = buildArtifactLinkLine(link);
  const target = `](${buildArtifactLinkUrl(link.spaceId, link.artifactId)})`;
  const lines = document.split('\n');

  const existing = lines.findIndex(l => l.includes(target));
  if (existing !== -1) {
    // The editor picks the bullet. A link the user moved into their own words
    // still opens the latest report, so those words stay as they are.
    const bullet = lines[existing].match(/^\s*[-*+] (?=\[)/)?.[0];
    if (bullet) lines[existing] = line.replace('- ', bullet);
    return lines.join('\n');
  }

  const headingIndex = lines.findIndex(l => l.trim() === REPORTS_HEADING);
  if (headingIndex === -1) {
    const body = document.replace(/\s+$/, '');
    const separator = body === '' ? '' : '\n\n';
    return `${body}${separator}${REPORTS_HEADING}\n\n${line}\n`;
  }

  // Append below the last list item of the section, so the newest report is at
  // the bottom and anything the user wrote under the heading stays put.
  let insertAt = headingIndex + 1;
  for (let i = headingIndex + 1; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) break;
    if (lines[i].trim() !== '') insertAt = i + 1;
  }
  lines.splice(insertAt, 0, line);
  return lines.join('\n');
}

export interface LinkArtifactParams {
  workspaceRoot: string;
  /** Real space id — never a synthetic page id. */
  spaceId: string;
  folder: string;
  link: ArtifactLink;
  /**
   * Page the comment was left on, when it was a child page rather than the
   * space's main canvas. The link follows the user to where they were reading.
   */
  pageName?: string;
}

/**
 * Write a report's link into the document the run was launched from. The user
 * is very likely still typing in it, so this changes the document on disk and
 * lets every open copy take the change in.
 */
export async function linkArtifactIntoDocument(params: LinkArtifactParams): Promise<void> {
  const { workspaceRoot, spaceId, folder, link, pageName } = params;
  let documentId = spaceId;
  let filePath = path.join(resolveSpaceFolder(workspaceRoot, folder), 'canvas.md');
  if (pageName) {
    const page = resolvePagePath(workspaceRoot, folder, pageName);
    if ('error' in page) throw new Error(page.error);
    documentId = `__page__${spaceId}/${encodeURIComponent(pageName)}`;
    filePath = page.path;
  }
  await editDocument({ documentId, filePath, workspace: workspaceRoot }, content => {
    // Only the text. The thread that asked for the report links to it as well.
    const document = splitCanvasDocument(content);
    const body = upsertArtifactLink(document.body, link);
    return body === document.body ? content : joinCanvasDocument({ ...document, body });
  });
}
