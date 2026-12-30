import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// Mock electron
vi.mock('electron', () => ({
  app: { getPath: () => '/mock/electron-path' },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('./notify', () => ({ notifyAllWindows: vi.fn() }));

vi.mock('./storage', async () => ({
  indexSkills: (await import('./storage-index')).indexSkills,
  getStorageGeneration: () => 0,
}));

import { closeDatabase, initDatabase, listSkills } from './database';
import { removeFolder } from './fixtures/real-workers.mjs';
import { syncAllSkills, getSkillsDir, startSkillWatcher, stopSkillWatcher } from './skill-watcher';
import { describeSkills } from './storage-skills';
import { notifyAllWindows } from './notify';

let testDir: string;
let wsRoot: string;

function setup() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-watcher-test-'));
  wsRoot = path.join(testDir, 'workspace');
  fs.mkdirSync(wsRoot, { recursive: true });

  const dbPath = path.join(testDir, 'test.db');
  const logPath = path.join(testDir, 'events');
  initDatabase(dbPath, logPath);
}

function createSkillOnDisk(name: string, frontmatter: string = '', body: string = '') {
  const dir = path.join(wsRoot, '.agents', 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  const content = frontmatter ? `---\n${frontmatter}\n---\n${body}` : body;
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf-8');
}

beforeEach(() => {
  vi.clearAllMocks();
  setup();
});

afterEach(() => {
  closeDatabase();
  removeFolder(testDir);
});

describe('skill-watcher', () => {
  describe('getSkillsDir', () => {
    it('returns the correct skills directory path', () => {
      expect(getSkillsDir('/ws')).toBe(path.join('/ws', '.agents', 'skills'));
    });
  });

  describe('skill files with something wrong in them', () => {
    const describeAll = () => {
      const skills = listSkills();
      return Object.fromEntries(describeSkills(wsRoot, skills).map((details, index) => [skills[index].id, { name: skills[index].name, ...details }]));
    };

    it('keeps every other skill working, and says what is wrong', async () => {
      createSkillOnDisk('a-good', 'name: First');
      createSkillOnDisk('b-list', 'name: [draft, wip]\ndescription: true');
      createSkillOnDisk('c-nested', 'name: Nested\ndescription:\n  Drafts notes: from merged PRs');
      createSkillOnDisk('d-broken', 'name: Broken\ndescription: Use when: the user asks');
      createSkillOnDisk('e-time', 'name: Late\nschedule: daily\nschedule_time: "24:00"');
      createSkillOnDisk('z-good', 'name: Last');

      await syncAllSkills(wsRoot);
      expect(describeAll()).toEqual({
        'a-good': { name: 'First', canvas: false },
        'b-list': { name: 'b-list', canvas: false, problem: expect.stringContaining('`name` in SKILL.md isn\'t plain text') },
        'c-nested': { name: 'Nested', canvas: false, problem: expect.stringContaining('`description`') },
        'd-broken': { name: 'd-broken', canvas: false, problem: expect.stringContaining('near line 3') },
        'e-time': {
          name: 'Late', canvas: false, problem: expect.stringContaining('`schedule_time`'),
          suggested_schedule: { frequency: 'daily', time: '09:00', day: null },
        },
        'z-good': { name: 'Last', canvas: false },
      });
    });

    it('lists linked skills it cannot use, without reading what they point at', async () => {
      const outside = path.join(testDir, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: Secret name\n---\n');
      createSkillOnDisk('real', 'name: Real');
      fs.symlinkSync(outside, path.join(getSkillsDir(wsRoot), 'linked'), 'dir');
      fs.symlinkSync(path.join(getSkillsDir(wsRoot), 'real'), path.join(getSkillsDir(wsRoot), 'alias'), 'dir');
      fs.symlinkSync(path.join(testDir, 'gone'), path.join(getSkillsDir(wsRoot), 'dangling'), 'dir');

      await syncAllSkills(wsRoot);
      expect(describeAll()).toEqual({
        alias: { name: 'Real', canvas: false },
        dangling: { name: 'dangling', canvas: false, problem: expect.stringContaining('isn\'t on this computer') },
        linked: { name: 'linked', canvas: false, problem: expect.stringContaining('outside the workspace') },
        real: { name: 'Real', canvas: false },
      });
    });

    it('starts even when the skills folder cannot be read', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      fs.mkdirSync(path.join(wsRoot, '.agents'));
      fs.writeFileSync(getSkillsDir(wsRoot), 'not a folder');
      await expect(startSkillWatcher(wsRoot)).resolves.toBeUndefined();
      expect(errors).toHaveBeenCalled();
      stopSkillWatcher();
      errors.mockRestore();
    });
  });

  describe('syncAllSkills', () => {
    it('indexes skills from disk into the database', async () => {
      createSkillOnDisk('pdf-processing', 'name: PDF Processing\ndescription: Handle PDFs');
      createSkillOnDisk('code-review', 'name: Code Review\ndescription: Review code');

      (await syncAllSkills(wsRoot));

      const skills = listSkills();
      expect(skills).toHaveLength(2);
      const names = skills.map(s => s.name).sort();
      expect(names).toEqual(['Code Review', 'PDF Processing']);

      // Each skill should have an auto-generated emoji
      for (const skill of skills) {
        expect(skill.emoji).toBeDefined();
        expect(skill.emoji.length).toBeGreaterThan(0);
      }
      // PDF skill should get the document emoji
      const pdf = skills.find(s => s.id === 'pdf-processing')!;
      expect(pdf.emoji).toBe('📄');
      expect(notifyAllWindows).toHaveBeenCalledWith('skills:changed');
    });

    it('uses folder name as fallback when no name in frontmatter', async () => {
      createSkillOnDisk('my-skill', '', '# Just a body');

      (await syncAllSkills(wsRoot));

      const skills = listSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].name).toBe('my-skill');
    });

    it('removes skills from DB that no longer exist on disk', async () => {
      createSkillOnDisk('keep-me', 'name: Keep Me');
      createSkillOnDisk('remove-me', 'name: Remove Me');

      (await syncAllSkills(wsRoot));
      expect(listSkills()).toHaveLength(2);

      // Remove one from disk
      fs.rmSync(path.join(wsRoot, '.agents', 'skills', 'remove-me'), { recursive: true });
      (await syncAllSkills(wsRoot));

      const skills = listSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].id).toBe('keep-me');
    });

    it('skips non-directory entries in the skills folder', async () => {
      fs.mkdirSync(getSkillsDir(wsRoot), { recursive: true });
      // Create a regular file (not a directory)
      fs.writeFileSync(path.join(wsRoot, '.agents', 'skills', 'not-a-dir.txt'), 'hello');
      createSkillOnDisk('real-skill', 'name: Real Skill');

      (await syncAllSkills(wsRoot));
      expect(listSkills()).toHaveLength(1);
    });

    it('skips folders without SKILL.md', async () => {
      const dir = path.join(wsRoot, '.agents', 'skills', 'empty-skill');
      fs.mkdirSync(dir, { recursive: true });
      // No SKILL.md inside

      (await syncAllSkills(wsRoot));
      expect(listSkills()).toHaveLength(0);
    });

    it('handles missing skills directory gracefully', async () => {
      // Don't create the skills dir
      (await syncAllSkills(wsRoot));
      expect(listSkills()).toHaveLength(0);
    });

    it.each([['Updated Name'], ['Name Original']])('updates DB when a skill is written twice in a moment (%s)', async (name) => {
      const filePath = path.join(wsRoot, '.agents', 'skills', 'my-skill', 'SKILL.md');
      // Windows keeps times in steps of about 16 ms, so both can get the same one.
      const now = new Date();
      createSkillOnDisk('my-skill', 'name: Original Name');
      fs.utimesSync(filePath, now, now);
      (await syncAllSkills(wsRoot));
      expect(listSkills()[0].name).toBe('Original Name');

      createSkillOnDisk('my-skill', `name: ${name}`);
      fs.utimesSync(filePath, now, now);
      (await syncAllSkills(wsRoot));
      expect(listSkills()[0].name).toBe(name);
    });

    it('uses emoji from frontmatter when provided', async () => {
      createSkillOnDisk('custom-emoji', 'name: My Skill\ndescription: Does things\nemoji: "🎸"');
      (await syncAllSkills(wsRoot));

      const skills = listSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].emoji).toBe('🎸');
    });

    it('auto-generates emoji when not specified in frontmatter', async () => {
      createSkillOnDisk('deploy-helper', 'name: Deploy Helper\ndescription: Automate deployments');
      (await syncAllSkills(wsRoot));

      const skills = listSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].emoji).toBe('🚀');
    });
  });
});
