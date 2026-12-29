/** A document is named by its space, or by one of these for anything else than a space's own canvas. */
export const pageId = (spaceId: string, page: string) => `__page__${spaceId}/${encodeURIComponent(page)}`;
export const fileId = (filePath: string) => `__file__${encodeURIComponent(filePath)}`;

/** The space a document belongs to, and which of its pages it is. A file outside of spaces has neither. */
export function parseDocumentId(documentId: string): { spaceId?: string; page?: string } {
  if (!documentId.startsWith('__')) return { spaceId: documentId };
  const [, spaceId, page] = /^__page__([^/]+)\/(.+)$/.exec(documentId) ?? [];
  return page ? { spaceId, page: decodeURIComponent(page) } : {};
}
