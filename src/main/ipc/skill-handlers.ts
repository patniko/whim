import { registerIpcHandler } from './registry';
import { shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import {
  clearSkillSchedule, createSkillDocument, deleteSkillDirectory, deleteSkillSchedule, describeSkills, getSkill,
  getSkillSchedule, isInitialized, listSkills, listSkillSchedules, readSkillDocument, removeSkill, saveSkillSchedule,
  upsertSkill, writeDocument,
} from '../storage';
import { rememberCanvasEditorContent, writeEditorFileWithMergeAsync } from '../services/canvas-editor-state';
import { getConfigValue } from '../config';
import { parseFrontmatter, serializeFrontmatter, splitFrontmatter, tryParseFrontmatter } from '../../shared/frontmatter';
import { getSkillsDir } from '../skill-watcher';
import { pickEmoji } from '../emoji-picker';
import { localTimeZone, validateScheduleOptions } from '../services/skill-schedule-store';
import { getAllMcpServers } from '../mcp';
import { notifyAllWindows } from '../notify';
import { invokeSkill } from '../skill-invocation';
import type { SkillFrontmatter, Skill, SkillInvocationInput, SkillScheduleFrequency } from '../../shared/types';
import type { ScheduleOptions } from '../../shared/skill-schedule';

/** What went wrong, in words for the user, next to the code callers can check. */
const MESSAGES = {
  no_workspace: 'Open a workspace first.',
  not_found: 'This skill is no longer in the workspace.',
  already_exists: 'A skill with this name already exists. Choose another name.',
  create_failed: 'whim couldn\'t create the skill\'s folder. Check that the workspace is writable and try again.',
  delete_failed: 'whim couldn\'t delete this skill. Close any program that has its folder open and try again.',
  invalid_frequency: 'Choose how often this skill runs.',
  invalid_time: 'Enter a time, such as 09:00.',
  invalid_day: 'Choose a weekday.',
  invalid_time_zone: 'whim doesn\'t know that time zone. Use a name such as America/Los_Angeles.',
  invalid_schedule_options: 'whim couldn\'t read these settings. Close the dialog and open it again.',
  invalid_read_only_servers: 'One of the selected sources is no longer set up. Close the dialog, open it again and choose the sources.',
  run_in_progress: 'This skill is running. Change where its results go when the run has finished.',
  save_failed: 'whim couldn\'t save this schedule. Try again.',
  clear_failed: 'whim couldn\'t remove this schedule. Try again.',
} as const;
type ErrorCode = keyof typeof MESSAGES;

function failure(error: ErrorCode): { error: ErrorCode; message: string } {
  return { error, message: MESSAGES[error] };
}

/** The failure for an error whose message is one of the codes above. */
function failureFrom(cause: unknown, fallback: ErrorCode): { error: ErrorCode; message: string } {
  const code = cause instanceof Error ? cause.message : '';
  if (Object.prototype.hasOwnProperty.call(MESSAGES, code)) return failure(code as ErrorCode);
  console.error(`[skills] ${fallback}:`, cause);
  return failure(fallback);
}

function sameSettings(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const comparable = (settings: Record<string, unknown>) =>
    JSON.stringify(Object.entries(settings).filter(([, value]) => value !== null && value !== undefined));
  return comparable(left) === comparable(right);
}

/** Skills as the list shows them: the indexed row, the current file and this computer's schedule. */
async function describe(workspace: string, skills: Skill[]): Promise<Skill[]> {
  const [details, schedules] = await Promise.all([describeSkills(workspace, skills), listSkillSchedules(workspace)]);
  return skills.map((skill, index) => {
    const found = schedules.find(schedule => schedule.skillId === skill.id);
    const listed: Skill = {
      ...skill, ...details[index],
      schedule: null, schedule_time: null, schedule_day: null, next_run_at: null, last_run_at: null,
    };
    if (!found) return listed;
    const { runs, ...schedule } = found;
    return {
      ...listed,
      suggested_schedule: undefined,
      schedule_details: schedule,
      ...(schedule.output === 'canvas' ? { schedule_runs: runs } : {}),
      ...(schedule.enabled
        ? { schedule: schedule.frequency, schedule_time: schedule.time, schedule_day: schedule.day, next_run_at: schedule.nextRunAt }
        : {}),
      last_run_at: schedule.lastRun?.startedAt ?? null,
    };
  });
}

export function registerSkillHandlers(): void {
  registerIpcHandler('skill:list', async () => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return [];
    return describe(workspace, await listSkills());
  });

  registerIpcHandler('skill:read', async (_event, skillId: string) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return { error: 'no_workspace' };

    const skill = (await getSkill(skillId));
    if (!skill) return { error: 'not_found' };

    try {
      const content = await readSkillDocument(workspace, skill.filePath);
      rememberCanvasEditorContent(`__skill__${skillId}`, content);
      const { frontmatter, body } = parseFrontmatter<SkillFrontmatter>(content);
      return { frontmatter, body };
    } catch (error) {
      return { error: 'read_failed', message: error instanceof Error ? error.message : String(error) };
    }
  });

  registerIpcHandler('skill:write', async (_event, skillId: string, frontmatter: Record<string, unknown>, body: string) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return { error: 'no_workspace' };

    const skill = (await getSkill(skillId));
    if (!skill) return { error: 'not_found' };

    try {
      const current = await readSkillDocument(workspace, skill.filePath);
      const settings = tryParseFrontmatter(current)?.frontmatter;
      // Keep the author's own formatting and comments unless a setting really changed.
      const content = settings && sameSettings(settings, frontmatter)
        ? (splitFrontmatter(current)?.block ?? '') + body
        : serializeFrontmatter(frontmatter as SkillFrontmatter, body);
      return await writeEditorFileWithMergeAsync(`__skill__${skillId}`, skill.filePath, content, async (merged, expected) => {
        await writeDocument({ filePath: skill.filePath, root: workspace, content: merged, expected });
      });
    } catch {
      return { error: 'write_failed' };
    }
  });

  registerIpcHandler('skill:create', async (_event, name: string) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return failure('no_workspace');

    // Slugify the name for the folder
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'new-skill';

    const skillsDir = getSkillsDir(workspace);
    const folderPath = path.join(skillsDir, slug);

    if (fs.existsSync(folderPath)) return failure('already_exists');

    const content = serializeFrontmatter(
      { name, description: '' } as SkillFrontmatter,
      '\n'
    );
    let filePath: string;
    try { filePath = await createSkillDocument(workspace, slug, content); }
    catch (error) { return failureFrom(error, 'create_failed'); }

    // The watcher will pick it up, but we can also index immediately
    const now = new Date().toISOString();
    const skill: Skill = {
      id: slug,
      name,
      description: '',
      emoji: pickEmoji(name, ''),
      folder: path.join('.agents/skills', slug),
      filePath,
      schedule: null,
      schedule_time: null,
      schedule_day: null,
      next_run_at: null,
      last_run_at: null,
      created_at: now,
      updated_at: now,
    };
    (await upsertSkill(skill));
    return skill;
  });

  registerIpcHandler('skill:delete', async (_event, skillId: string) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return failure('no_workspace');

    const skill = (await getSkill(skillId));
    if (!skill) return failure('not_found');

    try {
      await deleteSkillDirectory(workspace, skill.folder);
      await deleteSkillSchedule(workspace, skillId);
      (await removeSkill(skillId));
      notifyAllWindows('skills:changed');
      return { success: true as const };
    } catch (error) {
      return failureFrom(error, 'delete_failed');
    }
  });

  registerIpcHandler('skill:open-folder', async (_event, skillId: string) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return;

    const skill = (await getSkill(skillId));
    if (!skill) return;

    shell.openPath(path.join(workspace, skill.folder));
  });

  registerIpcHandler('skill:create-from-prompt', async (_event, description: string) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return { error: 'no_workspace' };

    const { launchQuickAgent } = await import('../agent-service');
    const skillsDir = getSkillsDir(workspace);

    // List existing skill slugs so the agent avoids collisions
    const existingSlugs = (await listSkills()).map(s => s.id);
    const existingNote = existingSlugs.length > 0
      ? `\nExisting skill folders (DO NOT overwrite these): ${existingSlugs.join(', ')}`
      : '';

    const systemPrompt = [
      'You are a skill template generator. The user will give you a short description of a skill they want to create.',
      'Your job is to:',
      '1. Choose a short, descriptive name for the skill (e.g. "Issue Triage", "PR Review", "Release Notes")',
      '2. Choose a unique kebab-case slug for the folder name (e.g. "issue-triage", "pr-review", "release-notes")',
      '3. Write a concise one-line description',
      '4. Write a detailed SKILL.md body with instructions for how an agent should perform this skill',
      '',
      `Create the skill folder and SKILL.md file inside: ${skillsDir}`,
      'The folder structure must be: {skills-dir}/{slug}/SKILL.md',
      existingNote,
      'IMPORTANT: Never overwrite an existing skill folder. Choose a unique slug.',
      '',
      'The SKILL.md file MUST have this exact format:',
      '```',
      '---',
      'name: <skill name>',
      "description: '<one-line description>'",
      '---',
      '',
      '<detailed instructions for the skill>',
      '```',
      '',
      'Create the folder and write the file. Do not ask for confirmation.',
    ].join('\n');

    const result = await launchQuickAgent(
      `${systemPrompt}\n\nUser description: ${description}`,
      workspace,
    );

    return result;
  });

  registerIpcHandler('skill:invoke', async (_event, input: SkillInvocationInput) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return { error: MESSAGES.no_workspace };
    if (!input || typeof input !== 'object' || typeof input.skillId !== 'string' || !input.skillId ||
        (input.intent !== undefined && typeof input.intent !== 'string') ||
        (input.run !== undefined && typeof input.run !== 'boolean') ||
        (input.preferredAgent !== undefined && input.preferredAgent !== null && typeof input.preferredAgent !== 'string')) {
      return { error: 'invalid_invocation' };
    }
    if (input.source !== undefined && !['side-panel', 'skill-card', 'skill-editor', 'api'].includes(input.source)) {
      return { error: 'invalid_source' };
    }
    // Scheduled context is main-process authority, never a renderer/API payload.
    return invokeSkill({
      skillId: input.skillId, intent: input.intent, run: input.run,
      preferredAgent: input.preferredAgent, source: input.source,
    });
  });

  registerIpcHandler('skill:schedule-sources', () => {
    return Object.keys(getAllMcpServers()).map(name => ({ name }));
  });

  registerIpcHandler('skill:set-schedule', async (_event, skillId: string, frequency: SkillScheduleFrequency, time: string, day: number | null, options?: ScheduleOptions) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return failure('no_workspace');

    const skill = (await getSkill(skillId));
    if (!skill) return failure('not_found');

    try {
      const existing = (await getSkillSchedule(workspace, skillId));
      const activeSchedule = existing?.enabled ? existing : null;
      const effectiveOptions = options ?? {
        timeZone: activeSchedule?.timeZone ?? localTimeZone(),
        intent: activeSchedule?.intent ?? '',
        readOnlyServers: activeSchedule?.readOnlyServers ?? [],
      };
      validateScheduleOptions(effectiveOptions);
      const known = new Set([...Object.keys(getAllMcpServers()), ...(activeSchedule?.readOnlyServers ?? [])]);
      if (effectiveOptions.readOnlyServers.some(name => !known.has(name))) return failure('invalid_read_only_servers');
      // weekly/biweekly require a day; daily/weekdays/monthly ignore it.
      const normalizedDay = (frequency === 'weekly' || frequency === 'biweekly') ? day : null;
      (await saveSkillSchedule(workspace, skillId, frequency, time, normalizedDay, effectiveOptions));
      return (await describe(workspace, [skill]))[0];
    } catch (error) {
      return failureFrom(error, 'save_failed');
    }
  });

  registerIpcHandler('skill:clear-schedule', async (_event, skillId: string) => {
    const workspace = getConfigValue('workspace');
    if (!workspace || !isInitialized()) return failure('no_workspace');

    try {
      (await clearSkillSchedule(workspace, skillId));
      return { success: true as const };
    } catch (error) {
      return failureFrom(error, 'clear_failed');
    }
  });
}
