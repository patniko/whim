import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getConfigValue } from './config';
import {
  assignSpaceFolder, createSpace, getSkill, getSkillSchedule, getSpace, listArtifacts, readSkillDocument, updateCanvasContent,
} from './storage';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter';
import { parseSkillFile } from './skill-file';
import { createSpaceFolder, resolveSpaceFolder, scheduleAutoCommit } from './workspace';
import { editDocument } from './services/canvas-editor-state';
import { buildScheduledInstructions, buildUnattendedNote } from './services/scheduled-instructions';
import { addRunNotice } from './services/scheduled-result';
import type { ScheduledInvocation } from '../shared/skill-schedule';
import { ARTIFACT_FILE, ARTIFACT_DATA_FILE, CANVASES_DIR } from './canvas/artifact-store';
import { buildRefreshFraming, resolveSpaceForSkill } from './services/skill-space-reuse';
import { withCanvasContract } from './canvas/canvas-contract';
import { WHIM_REPORT_CANVAS_ID } from './canvas/sdk-canvas-provider';
import { resolveSkillCanvasDefinition } from './canvas/skill-canvas-template';
import type {
  Space,
  SkillInvocationFrontmatter,
  SkillInvocationInput,
  SkillInvocationResult,
} from '../shared/types';

function normalizeIntent(intent?: string): string {
  return (intent || '').trim();
}

function buildInvocationInstructions(skillName: string, intent: string): string {
  if (intent) {
    return `Run the ${skillName} skill for this request:\n\n${intent}`;
  }
  return `Run the ${skillName} skill using its default instructions.`;
}

/** Prior artifacts in a reused space, described by path for the prompt. */
async function describePriorArtifacts(workspaceRoot: string, folder: string) {
  try {
    return (await listArtifacts(workspaceRoot, folder))
      .filter(a => a.published)
      .map(a => ({
        artifactId: a.artifactId,
        title: a.title,
        relativeHtmlPath: path.posix.join(CANVASES_DIR.split(path.sep).join('/'), a.artifactId, ARTIFACT_FILE),
        ...(a.hasData
          ? {
            relativeDataPath: path.posix.join(
              CANVASES_DIR.split(path.sep).join('/'), a.artifactId, ARTIFACT_DATA_FILE,
            ),
          }
          : {}),
      }));
  } catch {
    return [];
  }
}

function buildCanvasBody(title: string): string {
  return `# ${title}\n`;
}

type InvocationInput = SkillInvocationInput & { scheduledRun?: ScheduledInvocation };

export async function invokeSkill(input: InvocationInput): Promise<SkillInvocationResult | { error: string }> {
  // Serialize per skill. Reuse asks "is a run already using this space?" and
  // then writes canvas.md and launches — but the launch is what makes the run
  // visible to that question. Two overlapping occurrences of the same skill (a
  // schedule firing while the user runs it by hand) would both see an idle
  // space, both claim it, and the second would overwrite the first's
  // instructions before it had even started.
  return withSkillLock(input.skillId, async () => (await invokeSkillSerialized(input)));
}

/**
 * One in-flight invocation per skill id.
 *
 * The tail deliberately swallows rejections so a failed invocation cannot
 * poison later ones, and entries are dropped once nothing is queued behind
 * them so the map does not grow for the life of the process.
 */
const skillLocks = new Map<string, Promise<unknown>>();

async function withSkillLock<T>(skillId: string, fn: () => Promise<T>): Promise<T> {
  const prev = skillLocks.get(skillId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => undefined, () => undefined);
  skillLocks.set(skillId, tail);
  void tail.then(() => {
    if (skillLocks.get(skillId) === tail) skillLocks.delete(skillId);
  });
  return next;
}

async function invokeSkillSerialized(input: InvocationInput): Promise<SkillInvocationResult | { error: string }> {
  const workspace = getConfigValue('workspace');
  if (!workspace) return { error: 'Open a workspace first.' };

  const skill = (await getSkill(input.skillId));
  if (!skill) return { error: 'This skill is no longer in the workspace.' };

  // Only the card's plain "Run now" repeats what the schedule does. Anything
  // else is somebody asking for something, so it runs as an ordinary request.
  const request = normalizeIntent(input.intent);
  const saved = input.run && input.source === 'skill-card' && !request ? (await getSkillSchedule(workspace, skill.id)) : null;
  const schedule = saved?.enabled ? saved : null;
  const scheduledRun: ScheduledInvocation | undefined = input.scheduledRun ?? (schedule?.output === 'canvas'
    ? {
      scheduleId: schedule.id,
      runId: crypto.randomUUID(),
      scheduledAt: new Date().toISOString(),
      timeZone: schedule.timeZone,
      readOnlyServers: schedule.readOnlyServers,
      previousSpaceId: schedule.lastResultRun?.spaceId,
      lastSuccessfulAt: schedule.lastSuccessfulRun?.completedAt,
      manual: true,
    }
    : undefined);
  const resultFirst = !!scheduledRun && scheduledRun.output !== 'legacy';
  const intent = request || normalizeIntent(schedule?.intent);
  const createdAt = new Date().toISOString();
  let skillContent: string;
  try {
    skillContent = await readSkillDocument(workspace, skill.filePath);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const settings = parseSkillFile(skillContent, skill.id);

  const preferredAgent = input.preferredAgent?.trim() || settings.preferredAgent;
  const canvasArtifacts = resultFirst ? false : settings.canvas === true ? WHIM_REPORT_CANVAS_ID : settings.canvas;
  const wantsCanvas = typeof canvasArtifacts === 'string';
  const source = input.source ?? 'api';
  // Distinguishes this occurrence from earlier ones, so completion can tell a
  // freshly published report from one left by a previous run.
  const runId = scheduledRun?.runId ?? crypto.randomUUID();
  const titleSeed = resultFirst
    ? `${skill.name} - ${new Date(scheduledRun.scheduledAt).toLocaleDateString('en-US', {
      timeZone: scheduledRun.timeZone, year: 'numeric', month: 'short', day: 'numeric',
    })}`
    : request && !scheduledRun ? `${skill.name}: ${request}` : skill.name;

  // Only skills that produce artifacts reuse their space by default. A skill
  // that runs daily would otherwise leave a space per occurrence, and a hundred
  // near-identical spaces is worse than no report: the user stops reading them.
  const wantsReuse = !resultFirst && (settings.spaceMode === 'reuse'
    || (wantsCanvas && settings.spaceMode !== 'new'));
  const existingSpace = await earlierAttemptSpace(workspace, scheduledRun?.spaceId)
    ?? (wantsReuse
      ? (await resolveSpaceForSkill({
        skillId: skill.id,
        workspaceRoot: workspace,
        ...(settings.spaceMode ? { spaceMode: settings.spaceMode } : {}),
      })).space
      : null);

  let space: Space;
  let folder: string;
  if (existingSpace?.folder) {
    space = existingSpace;
    folder = existingSpace.folder;
  } else {
    space = (await createSpace({ body: titleSeed }, skill.id));
    folder = createSpaceFolder(workspace, space.id, skill.name);
    (await assignSpaceFolder(space.id, folder));
    space.folder = folder;
  }

  const reusedSpace = !!existingSpace?.folder;
  // Registering a canvas does not make a model use it, so a canvas run carries
  // an explicit obligation to publish one.
  // The contract has to name the canvas the agent will actually see, which is
  // namespaced when the skill ships its own template.
  const skillCanvas = wantsCanvas && canvasArtifacts !== WHIM_REPORT_CANVAS_ID
    ? resolveSkillCanvasDefinition(workspace, skill.id, canvasArtifacts as string)
    : null;
  let instructions = wantsCanvas
    ? withCanvasContract(
      buildInvocationInstructions(skill.name, intent),
      skillCanvas?.canvasId ?? WHIM_REPORT_CANVAS_ID,
    )
    : buildInvocationInstructions(skill.name, intent);
  if (reusedSpace) {
    // Without this the agent treats the space as blank and rewrites the report
    // from scratch, losing what the user had already read and acted on.
    instructions += buildRefreshFraming((await describePriorArtifacts(workspace, folder)));
  }
  if (scheduledRun && !resultFirst) instructions += `\n${buildUnattendedNote(scheduledRun.readOnlyServers)}`;
  if (resultFirst) {
    const previousSpace = scheduledRun.previousSpaceId ? (await getSpace(scheduledRun.previousSpaceId)) : null;
    const previousCanvas = previousSpace?.folder
      ? path.join(resolveSpaceFolder(workspace, previousSpace.folder), 'canvas.md')
      : undefined;
    instructions = buildScheduledInstructions(skill.name, intent, scheduledRun, previousCanvas);
    fs.writeFileSync(path.join(workspace, folder, 'skill-instructions.md'), skillContent, 'utf-8');
  }

  const frontmatter: SkillInvocationFrontmatter = {
    skills: [skill.id],
    instructions,
    ...(preferredAgent ? { preferred_agent: preferredAgent } : {}),
    ...(canvasArtifacts !== undefined ? { canvas_artifacts: canvasArtifacts } : {}),
    ...(resultFirst ? { space_mode: 'new' } : settings.spaceMode ? { space_mode: settings.spaceMode } : {}),
    skill_invocation: {
      skill_id: skill.id,
      source,
      ...(intent ? { source_prompt: intent } : {}),
      created_at: createdAt,
      run_id: runId,
      ...(scheduledRun ? {
        schedule_id: scheduledRun.scheduleId,
        scheduled_at: scheduledRun.scheduledAt,
        manual: scheduledRun.manual === true,
        ...(resultFirst ? {
          instruction_snapshot: 'skill-instructions.md',
          instruction_sha256: crypto.createHash('sha256').update(skillContent).digest('hex'),
        } : {}),
      } : {}),
    },
  };

  const canvasPath = path.join(workspace, folder, 'canvas.md');
  let canvasContent = '';
  if (reusedSpace && fs.existsSync(canvasPath)) {
    await editDocument({ documentId: space.id, filePath: canvasPath, workspace }, current => {
      const existing = parseFrontmatter<Record<string, unknown>>(current);
      return canvasContent = serializeFrontmatter({ ...existing.frontmatter, ...frontmatter }, existing.body);
    });
  } else {
    canvasContent = serializeFrontmatter(frontmatter, resultFirst
      ? `${buildCanvasBody(titleSeed)}\nPreparing your result. The skill is linked above; findings will appear here.\n`
      : buildCanvasBody(titleSeed));
    fs.writeFileSync(canvasPath, canvasContent, 'utf-8');
  }
  (await updateCanvasContent(space.id, canvasContent));
  scheduleAutoCommit(workspace);

  if (!input.run) {
    return { space, canvasContent };
  }

  const { launchDocumentAgent } = await import('./agent-service');
  const agentResult = await launchDocumentAgent(space.id, workspace, folder, {
    ...(preferredAgent ? { personaHandle: preferredAgent } : {}),
    promptOverride: instructions,
    ...(scheduledRun ? { scheduledRun } : {}),
  });
  if ('error' in agentResult) {
    // The scheduler tries its own runs again before it says anything.
    if (scheduledRun?.manual) await addRunNotice(workspace, space.id, { status: 'failed', summary: agentResult.error });
    return { space, canvasContent, error: agentResult.error };
  }

  return { space, canvasContent, agent: agentResult };
}

/** The space a failed or interrupted attempt left behind, so trying again doesn't leave another one. */
async function earlierAttemptSpace(workspace: string, spaceId: string | undefined): Promise<Space | null> {
  const space = spaceId ? await getSpace(spaceId) : null;
  return space?.folder && fs.existsSync(path.join(workspace, space.folder)) ? space : null;
}
