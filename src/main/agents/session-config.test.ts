import { expect, it, vi } from 'vitest';
import * as path from 'path';

vi.mock('electron', () => ({ app: { getPath: () => '/mock', isPackaged: false, on: vi.fn() } }));
vi.mock('../ai', () => ({}));
vi.mock('../storage', () => ({
  listSkills: async () => [
    { id: 'pdf-processing', name: 'PDF Processing' },
    { id: 'code-review', name: 'Code Review' },
    { id: 'writing', name: 'Writing Assistant' },
  ],
}));

import { resolveLinkedSkills } from './session-config';

it.each([
  ['no frontmatter', '# Hello world'],
  ['no skills in its frontmatter', '---\nname: My canvas\n---\n# Hello'],
  ['an empty list', '---\nskills: []\n---\n# Hello'],
])('loads no skills for a canvas with %s', async (_name, content) => {
  expect(await resolveLinkedSkills(content, '/workspace')).toBeUndefined();
});

it.each([
  ['a list', 'skills:\n  - pdf-processing\n  - writing', ['Code Review']],
  ['an inline list', 'skills: [pdf-processing]', ['Code Review', 'Writing Assistant']],
  ['a skill that no longer exists', 'skills: [gone]', ['PDF Processing', 'Code Review', 'Writing Assistant']],
])('switches off every skill the canvas does not link (%s)', async (_name, frontmatter, disabledSkills) => {
  expect(await resolveLinkedSkills(`---\n${frontmatter}\n---\n# Hello`, '/workspace')).toEqual({
    directories: [path.join('/workspace', '.agents', 'skills')], disabledSkills,
  });
});
