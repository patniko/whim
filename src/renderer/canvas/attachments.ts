import type { WhimAPI } from '../../shared/whim-api';
import { markdownLink } from './text-editor';

declare const whimAPI: WhimAPI;

/** The main process refuses larger files. Checked here first, since reading one could exhaust memory. */
const MAX_FILE_MB = 25;

/** The files on the clipboard, or none when the text next to them is what was copied. */
export function pastedFiles(data: DataTransfer | null): File[] {
  const files = Array.from(data?.files ?? []);
  if (!files.length) return files;
  // Spreadsheets add a picture of the copied cells. File managers add the file names.
  const names = files.map(({ name }) => name.normalize());
  const lines = data!.getData('text/plain').split(/\r?\n/).filter(Boolean);
  return lines.every(line => names.includes(line.split(/[\\/]/).pop()!.normalize())) ? files : [];
}

export interface AddedFile {
  name: string;
  path: string;
}

/** Copy a file into the space of a document. Rejects with a message for the user. */
export async function addFile(documentId: string, file: File): Promise<AddedFile> {
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    throw new Error(`“${file.name}” is larger than ${MAX_FILE_MB} MB, so it can’t be added.`);
  }
  let reason: string | undefined;
  try {
    const data = Array.from(new Uint8Array(await file.arrayBuffer()));
    const { relativePath, filename, error } = await whimAPI.pasteFile(documentId, file.name, data);
    if (relativePath) return { name: filename ?? file.name, path: relativePath };
    reason = error;
  } catch (error) {
    console.error('[canvas] Could not add a file:', error);
  }
  throw new Error(reason ? `“${file.name}”: ${reason}` : `Couldn’t add “${file.name}”.`);
}

/** How an added file appears in the text: pictures as they are, anything else as a link. */
export function fileMarkdown({ name, path }: AddedFile, type: string): string {
  // Addresses are percent-decoded when they are used, so a `%` in a file name has to be encoded.
  const address = path.replace(/%/g, '%25');
  // Chromium can't draw these two.
  if (/^image\/(?!hei[cf]|tiff)/.test(type)) return `!${markdownLink(name, address)}`;
  const icon = type.startsWith('audio/') ? '🎵' : type.startsWith('video/') ? '🎬' : '📎';
  return markdownLink(`${icon} ${name}`, address);
}
