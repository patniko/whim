import { describe, expect, it } from 'vitest';
import { parseSkillFile } from './skill-file';

const parse = (settings: string) => parseSkillFile(`---\n${settings}\n---\nDo it.\n`, 'folder');

describe('parseSkillFile', () => {
  it('reads every setting as the text the author wrote', () => {
    expect(parse('name: 1.10\ndescription: >\n  Two\n  lines\nemoji: 🧪\npreferred_agent: research\ncanvas: digest\nspace_mode: reuse')).toEqual({
      name: '1.10', description: 'Two lines', emoji: '🧪', preferredAgent: 'research', canvas: 'digest', spaceMode: 'reuse',
    });
    expect(parse('canvas: true').canvas).toBe(true);
    expect(parse('canvas: false').canvas).toBe(false);
  });

  it('reads a file saved by a Windows editor', () => {
    const content = '\uFEFF---\r\nname: Triage\r\nschedule: Weekly\r\nschedule_time: 9:05\r\nschedule_day: 2\r\n---\r\nDo it.\r\n';
    expect(parseSkillFile(content, 'folder')).toEqual({
      name: 'Triage', description: '', suggestedSchedule: { frequency: 'weekly', time: '09:05', day: 2 },
    });
  });

  it.each([
    ['name:\n  first: Dana', '`name`'],
    ['name: Triage\ndescription: Use when: asked', 'near line 3'],
    ['schedule: hourly', '`schedule`'],
    ['schedule: daily\nschedule_time: 24:00', '`schedule_time`'],
    ['schedule: weekly\nschedule_day: Monday', '`schedule_day`'],
    ['space_mode: sometimes', '`space_mode`'],
  ])('says what is wrong with %j and carries on', (settings, problem) => {
    const file = parse(settings);
    expect(file.problem).toContain(problem);
    expect(file.name).toBeTypeOf('string');
  });
});
