import * as fs from 'fs';
import * as path from 'path';
import { upsertSkill, removeSkill, listSkills, getSkill } from './database';
import { pickEmoji } from './emoji-picker';
import { parseSkillFile, type SkillFile } from './skill-file';
import { readSkillDocument } from './storage-skills';
import type { Skill } from '../shared/types';

const SKILLS_DIR = path.join('.agents', 'skills');
const SKILL_FILE = 'SKILL.md';
const metadata = new Map<string, { size: number; mtimeMs: number; skill: Skill }>();
/** Longer than the steps in which any file system keeps times. */
const SETTLED_MS = 2_000;
/** What comes from the file. Its time alone can stay the same when it is written twice in a moment. */
const FROM_FILE = ['name', 'description', 'emoji', 'filePath', 'updated_at'] as const;

/** The skill in a folder, or null when the folder doesn't hold one. */
function readSkillFolder(wsRoot: string, folderName: string): Skill | null {
  const folder = path.join(SKILLS_DIR, folderName);
  const directory = path.join(wsRoot, folder);
  const filePath = path.join(directory, SKILL_FILE);
  let stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat) {
    // A link whose target isn't on this computer stays listed, so the user can see why it doesn't work.
    stat = fs.lstatSync(directory);
    if (!stat.isSymbolicLink() || fs.existsSync(directory)) return null;
  }

  const cached = metadata.get(filePath);
  if (cached?.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.skill;
  let file: SkillFile;
  try {
    file = parseSkillFile(readSkillDocument(wsRoot, filePath), folderName);
  } catch {
    // The list reads the file again and explains what is wrong with it.
    file = { name: folderName, description: '' };
  }

  const skill: Skill = {
    id: folderName,
    name: file.name,
    description: file.description,
    emoji: file.emoji ?? pickEmoji(file.name, file.description),
    folder,
    filePath,
    schedule: null,
    schedule_time: null,
    schedule_day: null,
    next_run_at: null,
    last_run_at: null,
    created_at: stat.birthtime.toISOString(),
    updated_at: stat.mtime.toISOString(),
  };
  if (Date.now() - stat.mtimeMs > SETTLED_MS) metadata.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs, skill });
  return skill;
}

/** Scan all skill folders and sync DB state. */
export function indexSkills(wsRoot: string): void {
  let cursor: string | undefined;
  do { cursor = indexSkillsBatch(wsRoot, cursor).cursor; } while (cursor);
}

export function indexSkillsBatch(wsRoot: string, cursor?: string): { cursor?: string } {
  const skillsDir = path.join(wsRoot, SKILLS_DIR);
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(skillsDir).filter(entry => !entry.startsWith('.')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('[skills] Could not list the skills folder:', error);
      return {};
    }
  }
  const batch = entries.filter(entry => cursor === undefined || entry > cursor).slice(0, 16);
  for (const entry of batch) {
    try {
      const skill = readSkillFolder(wsRoot, entry);
      if (!skill) {
        removeSkill(entry);
        continue;
      }
      const existing = getSkill(skill.id);
      if (!existing || FROM_FILE.some(key => existing[key] !== skill[key])) upsertSkill(skill);
    } catch (error) {
      console.error(`[skills] Could not index ${entry}:`, error);
    }
  }
  const last = batch[batch.length - 1];
  if (last !== undefined && entries.some(entry => entry > last)) return { cursor: last };

  // Remove skills from DB that no longer exist on disk
  const foundIds = new Set(entries);
  const existing = listSkills();
  for (const skill of existing) {
    if (!foundIds.has(skill.id)) {
      removeSkill(skill.id);
    }
  }

  for (const file of metadata.keys()) {
    if (!file.startsWith(skillsDir + path.sep) || !foundIds.has(path.basename(path.dirname(file)))) metadata.delete(file);
  }
  return {};
}
