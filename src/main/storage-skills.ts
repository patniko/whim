import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { parseSkillFile } from './skill-file';
import { readDocument, writeDocument } from './storage-documents';
import { syncDirectory } from './persistence-snapshot';
import { isPathContainedBy } from './workspace';
import type { Skill } from '../shared/types';

function skillDirectory(workspace: string, folder: string): string {
  const root = path.join(workspace, '.agents', 'skills');
  const directory = path.resolve(workspace, folder);
  if (directory === root || !isPathContainedBy(root, directory) || !isPathContainedBy(workspace, directory)) throw new Error('Invalid skill directory');
  return directory;
}

export function createSkillDocument(workspace: string, slug: string, content: string): string {
  if (!/^[a-z0-9-]+$/.test(slug)) throw new Error('Invalid skill name');
  const directory = skillDirectory(workspace, path.join('.agents', 'skills', slug));
  for (const parent of [path.join(workspace, '.agents'), path.dirname(directory)]) {
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent);
      syncDirectory(path.dirname(parent));
    }
  }
  fs.mkdirSync(directory);
  syncDirectory(path.dirname(directory));
  const filePath = path.join(directory, 'SKILL.md');
  writeDocument({ root: workspace, filePath, content, expected: undefined });
  return filePath;
}

export function deleteSkillDirectory(workspace: string, folder: string): void {
  const directory = skillDirectory(workspace, folder);
  // Windows refuses to move a folder that is in use, so a skill is never left half deleted.
  const removed = path.join(path.dirname(directory), `.deleted-${randomUUID()}`);
  try {
    fs.renameSync(directory, removed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  fs.rmSync(removed, { recursive: true, force: true, maxRetries: 3 });
  syncDirectory(path.dirname(directory));
}

/** Read a SKILL.md, or fail with a reason the user can act on. */
export function readSkillDocument(workspace: string, filePath: string): string {
  try {
    return readDocument(filePath, workspace);
  } catch (error) {
    throw new Error(unreadableReason(workspace, filePath, (error as NodeJS.ErrnoException).code));
  }
}

function unreadableReason(workspace: string, filePath: string, code: string | undefined): string {
  if (!fs.existsSync(filePath)) {
    return fs.lstatSync(path.dirname(filePath), { throwIfNoEntry: false })?.isSymbolicLink()
      ? 'This skill is a link to a folder that isn\'t on this computer.'
      : 'This skill\'s SKILL.md is missing. Restore the file, or delete the skill.';
  }
  if (!isPathContainedBy(workspace, filePath)) {
    return 'This skill is a link to a folder outside the workspace, so whim can\'t use it. Copy the folder into .agents/skills instead.';
  }
  return code === 'EACCES' || code === 'EPERM'
    ? 'whim isn\'t allowed to read this skill\'s SKILL.md. Check the file\'s permissions.'
    : 'This skill\'s SKILL.md can\'t be read.';
}

/** What the skills list shows from each file. Read every time, so it matches what a run would do. */
export function describeSkills(
  workspace: string, skills: Pick<Skill, 'id' | 'filePath'>[],
): Pick<Skill, 'canvas' | 'suggested_schedule' | 'problem'>[] {
  return skills.map(({ id, filePath }) => {
    try {
      const { canvas, suggestedSchedule, problem } = parseSkillFile(readSkillDocument(workspace, filePath), id);
      return {
        canvas: !!canvas,
        ...(suggestedSchedule ? { suggested_schedule: suggestedSchedule } : {}),
        ...(problem ? { problem } : {}),
      };
    } catch (error) {
      return { canvas: false, problem: (error as Error).message };
    }
  });
}
