import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../ai', () => ({ findSimilarSpace: vi.fn(async () => null) }));
vi.mock('../notify', () => ({ notifyAllWindows: vi.fn() }));
vi.mock('../storage', () => ({ listSpaces: vi.fn() }));

import { findSimilarSpace } from '../ai';
import { notifyAllWindows } from '../notify';
import { listSpaces } from '../storage';
import { searchForRecall } from './recall';
import type { Space } from '../../shared/types';

const space = (id: string, description: string, updated_at: string, status: Space['status'] = 'captured') =>
  ({ id, description, updated_at, status }) as Space;
const offered = () => vi.mocked(findSimilarSpace).mock.lastCall?.[1].map(candidate => (candidate as Space).id);

beforeEach(() => {
  vi.clearAllMocks();
  // Completed spaces come last in the list, however well they match.
  vi.mocked(listSpaces).mockResolvedValue([
    ...Array.from({ length: 40 }, (_, i) => space(`open-${i}`, `Something else ${i}`, `2026-01-${String(i % 28 + 1).padStart(2, '0')}`)),
    space('completed', 'Renew the TLS certificate', '2025-01-01', 'done'),
    space('new', 'Renew TLS certificate again', '2026-02-01'),
  ]);
});

it('offers a completed space that matches, however many are open', async () => {
  vi.mocked(findSimilarSpace).mockResolvedValueOnce({ space_id: 'completed' } as never);
  await searchForRecall('new', 'Renew TLS certificate again');
  expect(offered()?.[0]).toBe('completed');
  expect(offered()).not.toContain('new');
  expect(notifyAllWindows).toHaveBeenCalledWith('space:recall', { spaceId: 'new', match: { space_id: 'completed' } });
});

it('offers the latest spaces when no words match, for the model to judge', async () => {
  await searchForRecall('new', 'Zertifikat verlängern');
  expect(offered()).toHaveLength(8);
  expect(offered()?.[0]).toBe('open-27');
  expect(notifyAllWindows).not.toHaveBeenCalled();
});
