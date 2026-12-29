import * as yaml from 'js-yaml';
import { splitFrontmatter } from '../shared/frontmatter';
import type { SkillScheduleFrequency, SuggestedSchedule } from '../shared/types';

/** What whim uses from a SKILL.md. A setting it can't use is left out and explained in `problem`. */
export interface SkillFile {
  name: string;
  description: string;
  emoji?: string;
  preferredAgent?: string;
  /** Where runs publish a report: a template id, `true` for the built-in one, `false` for nowhere. */
  canvas?: string | boolean;
  spaceMode?: 'new' | 'reuse';
  suggestedSchedule?: SuggestedSchedule;
  problem?: string;
}

const FREQUENCIES: readonly SkillScheduleFrequency[] = ['daily', 'weekdays', 'weekly', 'biweekly', 'monthly'];
const EMOJI_RE = /^[\p{Extended_Pictographic}\p{Emoji_Component}]{1,32}$/u;

function readFields(content: string, problems: string[]): Record<string, unknown> {
  const block = splitFrontmatter(content);
  if (!block) return {};
  try {
    // Every value stays the text the author wrote, so `1.10` or `true` is a valid name.
    return (yaml.load(block.yaml, { schema: yaml.FAILSAFE_SCHEMA }) ?? {}) as Record<string, unknown>;
  } catch (error) {
    const line = error instanceof yaml.YAMLException && error.mark ? ` near line ${error.mark.line + 2}` : '';
    problems.push(`whim can't read the settings at the top of SKILL.md${line}. Put quotes around any text that contains a colon.`);
    return {};
  }
}

/** Read a skill file someone else may have written. It never throws, so one bad file can't affect other skills. */
export function parseSkillFile(content: string, folderName: string): SkillFile {
  const problems: string[] = [];
  const fields = readFields(content, problems);
  const text = (key: string, limit = 100): string | undefined => {
    const value = fields[key];
    if (value === undefined || value === null || value === 'null' || value === '~') return undefined;
    if (typeof value !== 'string') {
      problems.push(`\`${key}\` in SKILL.md isn't plain text. Put quotes around it.`);
      return undefined;
    }
    return value.replace(/\s+/g, ' ').trim().slice(0, limit) || undefined;
  };
  /** A setting with fixed spellings. */
  const setting = <T>(key: string, read: (value: string) => T | undefined, expected: string): T | undefined => {
    const value = text(key);
    if (value === undefined) return undefined;
    const result = read(value);
    if (result === undefined) problems.push(`\`${key}\` in SKILL.md must be ${expected}.`);
    return result;
  };

  const name = text('name') ?? folderName;
  const description = text('description', 1024) ?? '';
  const emoji = text('emoji');
  const preferredAgent = text('preferred_agent');
  const canvas = text('canvas');
  const spaceMode = setting('space_mode', value => value === 'new' || value === 'reuse' ? value : undefined, '`new` or `reuse`');

  const frequency = setting('schedule', value => FREQUENCIES.find(known => known === value.toLowerCase()),
    'daily, weekdays, weekly, biweekly or monthly');
  const time = setting('schedule_time', value => /^([01]?\d|2[0-3]):[0-5]\d$/.test(value) ? value.padStart(5, '0') : undefined,
    'a 24-hour time such as 08:30');
  const day = setting('schedule_day', value => /^[0-6]$/.test(value) ? Number(value) : undefined,
    'a number from 0 (Sunday) to 6 (Saturday)');

  return {
    name,
    description,
    ...(emoji && EMOJI_RE.test(emoji) ? { emoji } : {}),
    ...(preferredAgent ? { preferredAgent } : {}),
    ...(canvas ? { canvas: canvas === 'true' ? true : canvas === 'false' ? false : canvas } : {}),
    ...(spaceMode ? { spaceMode } : {}),
    ...(frequency ? { suggestedSchedule: { frequency, time: time ?? '09:00', day: day ?? null } } : {}),
    ...(problems.length ? { problem: problems.join(' ') } : {}),
  };
}
