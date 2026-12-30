import { listSpaces } from '../storage';
import { findSimilarSpace } from '../ai';
import { notifyAllWindows } from '../notify';

const MAX_CANDIDATES = 8;

const significantWords = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));

/**
 * Look for earlier work on the same thing, open or completed. The model picks
 * among the spaces that share most words with the new one, then the latest.
 */
export async function searchForRecall(spaceId: string, description: string): Promise<void> {
  try {
    const words = significantWords(description);
    const candidates = (await listSpaces())
      .filter(space => space.id !== spaceId)
      .map(space => ({ space, overlap: [...significantWords(space.description)].filter(word => words.has(word)).length }))
      .sort((a, b) => b.overlap - a.overlap || b.space.updated_at.localeCompare(a.space.updated_at))
      .slice(0, MAX_CANDIDATES)
      .map(({ space }) => space);
    if (candidates.length === 0) return;

    const match = await findSimilarSpace(description, candidates);
    if (match) notifyAllWindows('space:recall', { spaceId, match });
  } catch (err) {
    console.error('[recall] Search failed:', err);
  }
}
