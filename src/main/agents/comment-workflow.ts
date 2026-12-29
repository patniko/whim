import * as path from 'path';
import type { AgentSession } from '../../shared/types';
import { joinComments, splitComments } from '../../shared/canvas-document';
import { getConfigValue, type AgentPersona } from '../config';
import type { AgentRecord, AgentRegistry, CommentAgentContext } from './agent-registry';
import type { AgentNotifier } from './agent-notifier';
import type { AgentPersistence } from './agent-persistence';
import type { InteractionBroker } from './interaction-broker';
import { canvasAttachment, newAgentRecord, readCanvasFile, startAgent, type LaunchResult } from './sdk-runner';
import { findPersona, type SessionPlan } from './session-config';
import { getCustomTools } from '../tools';
import { resolveRunCanvasConfig } from '../canvas/canvas-launch';
import { personaCanvasPolicy } from '../canvas/canvas-policy';
import { withCanvasContract } from '../canvas/canvas-contract';
import { toArtifactId } from '../canvas/artifact-store';
import { linkArtifactIntoDocument, buildArtifactLinkUrl } from '../canvas/artifact-linkback';
import { editDocument } from '../services/canvas-editor-state';
import { parseSyntheticPageId, resolveCommentLaunchTarget } from '../services/comment-launch-target';
import { resolveSpaceFolder, scheduleAutoCommit } from '../workspace';

/** Shared dependencies injected from agent-service at init time. */
let registry: AgentRegistry;
let notifier: AgentNotifier;
let persistence: AgentPersistence;
let broker: InteractionBroker;

export interface CommentAgentDocumentTarget {
  documentPath?: string;
  documentDisplayName?: string;
  documentLabel?: string;
}

export function initCommentWorkflow(deps: {
  registry: AgentRegistry;
  notifier: AgentNotifier;
  persistence: AgentPersistence;
  broker: InteractionBroker;
}): void {
  registry = deps.registry;
  notifier = deps.notifier;
  persistence = deps.persistence;
  broker = deps.broker;
}

/** Launch an agent session triggered by an @mention in a canvas comment */
export async function launchCommentAgent(
  spaceId: string,
  commentBody: string,
  quotedText: string,
  anchor: { prefix?: string; suffix?: string },
  persona: AgentPersona,
  threadId: string | null,
  workspaceRoot: string,
  spaceFolder: string,
  document: CommentAgentDocumentTarget = {},
): Promise<LaunchResult> {
  const workingDir = resolveSpaceFolder(workspaceRoot, spaceFolder);
  const canvasPath = document.documentPath ?? path.join(workingDir, 'canvas.md');
  const record = newAgentRecord(persona, {
    spaceId,
    selectedText: commentBody,
    anchor: { quote: quotedText, prefix: anchor.prefix || '', suffix: anchor.suffix || '' },
    summary: 'Starting...',
    canvasSnapshot: { path: canvasPath, hashBefore: readCanvasFile(canvasPath).hash },
    commentContext: {
      threadId,
      personaHandle: persona.handle,
      commentBody,
      quotedText,
      anchor,
      documentDisplayName: document.documentDisplayName ?? 'canvas.md',
      documentLabel: document.documentLabel ?? 'canvas document',
      publishedArtifacts: [],
    },
  });
  const { agentId } = record;

  // Shown right away: creating the session can take a while, and the user can
  // already stop it.
  registry.set(agentId, record);
  try {
    await persistence.createFromRecord(record, workingDir);
  } catch (error) {
    registry.delete(agentId);
    return { error: error instanceof Error ? error.message : 'Failed to create agent record' };
  }
  notifier.notifyRenderer('agent:status-changed', {
    agentId, status: record.status, summary: record.summary, spaceId, threadId,
  });

  const plan = commentPlan(record, persona, workspaceRoot, workingDir);
  // The user named an agent whose whole job is producing a report; being asked
  // to approve the tools that do it is a prompt with one sensible answer.
  // Deliberately narrow — every other permission still prompts.
  if (plan.canvas) record.autoApproveCanvasTools = true;
  return startAgent(plan, {
    prompt: commentBody,
    attachments: canvasAttachment(canvasPath, record.commentContext?.documentDisplayName),
  });
}

/** What the session of a comment agent needs, when it starts and each time it is resumed. */
function commentPlan(
  record: AgentRecord, persona: AgentPersona | undefined, workspaceRoot: string, workingDir: string,
): SessionPlan {
  const { agentId, spaceId } = record;
  const { threadId, commentBody, quotedText, documentDisplayName, documentLabel } = record.commentContext!;

  // A comment on a child page still belongs to the page's space. Artifacts are
  // stored and served per real space — `getSpace` cannot resolve a synthetic
  // page id — so the canvas run is given the real one, while the comment thread
  // keeps the synthetic id it was raised against.
  const pageTarget = parseSyntheticPageId(spaceId);
  const realSpaceId = pageTarget?.realSpaceId ?? spaceId;

  // Canvas capability comes from the persona here, not from frontmatter: the
  // document is the user's own writing and says nothing about reports, so the
  // handle they mentioned is what expresses the intent.
  const canvas = resolveRunCanvasConfig({
    workspaceRoot,
    workingDir,
    spaceId: realSpaceId,
    agentId,
    policy: personaCanvasPolicy(persona?.canvas, agentId),
    // Each thread gets its own report. Two comments on the same document are two
    // different questions, and both would otherwise default to the same artifact
    // id, so the second run would overwrite the first report with no trace of it.
    pinnedArtifactId: toArtifactId(`comment-${threadId ?? agentId}`, `comment-${agentId}`),
    hooks: {
      onArtifactPublished: async ({ artifactId, title, status }) => {
        const report = { artifactId, title, ...(status ? { status } : {}) };
        await linkArtifactIntoDocument({
          workspaceRoot,
          spaceId: realSpaceId,
          folder: path.basename(workingDir),
          ...(pageTarget ? { pageName: pageTarget.pageName } : {}),
          link: { spaceId: realSpaceId, ...report },
        });
        const context = record.commentContext!;
        context.publishedArtifacts = [
          ...context.publishedArtifacts.filter(published => published.artifactId !== artifactId), report,
        ];
      },
    },
  });

  const context = `You are responding to a comment on a ${documentLabel}. The user wrote:

Comment: "${commentBody}"
On this text: "${quotedText}"

The full ${documentLabel} is available as ${documentDisplayName} in the working directory.
Your last message is posted as your reply in the comment thread, so make it answer the comment by itself.
If you make changes to ${documentDisplayName}, clearly describe what you changed.`;
  return {
    record,
    workingDir,
    persona,
    // Registering a canvas does not make a model use it, so the obligation to
    // publish is stated explicitly — the same contract skill runs carry.
    context: canvas ? withCanvasContract(context, canvas.canvasId) : context,
    tools: getCustomTools(record, broker),
    canvas: canvas?.session,
  };
}

/** Rebuild what a saved comment agent was working on. */
export async function restoreCommentPlan(record: AgentRecord, saved: AgentSession, workspaceRoot: string): Promise<SessionPlan> {
  const target = await resolveCommentLaunchTarget(record.spaceId, workspaceRoot);
  if ('error' in target) throw new Error('The canvas this worker was called from no longer exists. Start a new worker to continue.');
  const workingDir = resolveSpaceFolder(workspaceRoot, target.folder);
  const canvasPath = target.documentPath ?? path.join(workingDir, 'canvas.md');
  record.canvasSnapshot = { path: canvasPath, hashBefore: readCanvasFile(canvasPath).hash };
  record.commentContext = {
    threadId: saved.comment_thread_id ?? null,
    personaHandle: saved.persona_handle ?? '',
    commentBody: saved.prompt,
    quotedText: saved.quoted_text ?? '',
    anchor: {},
    documentDisplayName: target.documentDisplayName ?? 'canvas.md',
    documentLabel: target.documentLabel ?? 'canvas document',
    publishedArtifacts: [],
  };
  return commentPlan(record, findPersona(saved.persona_handle), workspaceRoot, workingDir);
}

/** Answer in the thread the agent was called from, and end its presence there. */
export async function handleCommentAgentCompletion(record: AgentRecord, changedCanvas: boolean): Promise<void> {
  const { agentId, spaceId, commentContext } = record;
  if (!commentContext) return;
  notifier.notifyRenderer('agent:presence-ended', { agentId, spaceId });

  const { threadId, personaHandle } = commentContext;
  const text = replyText(record, commentContext, changedCanvas);
  commentContext.publishedArtifacts = [];
  record.lastMessage = undefined;
  if (!threadId) return;
  try {
    await replyInThread(spaceId, threadId, `@${personaHandle}: ${text}`);
  } catch (error) {
    // The answer is still in the worker's own chat.
    console.error(`[comment-workflow] The reply of ${agentId} could not be added to its thread:`, error);
  }
}

/** Add a comment to a thread, whether or not its document is open anywhere. */
export async function replyInThread(documentId: string, threadId: string, body: string): Promise<void> {
  const workspace = getConfigValue('workspace');
  if (!workspace) return;
  await editDocument({ documentId }, content => {
    const document = splitComments(content);
    const thread = document.threads.find(({ id }) => id === threadId);
    // The user may have deleted the thread in the meantime.
    if (!thread) return content;
    thread.comments = [...thread.comments, { body, updatedAt: new Date().toISOString() }];
    return joinComments(document.body, document.threads);
  });
  scheduleAutoCommit(workspace);
}

function replyText(record: AgentRecord, { publishedArtifacts }: CommentAgentContext, changedCanvas: boolean): string {
  const page = parseSyntheticPageId(record.spaceId);
  // A report is the answer, so the reply is the way into it — the user is
  // looking at this thread, not at the space list where the chip appears.
  if (publishedArtifacts.length > 0) {
    return publishedArtifacts.map(({ artifactId, title, status }) => (
      `[${title}](${buildArtifactLinkUrl(page?.realSpaceId ?? record.spaceId, artifactId)})${status ? ` — ${status}` : ''}`
    )).join('\n');
  }
  return [
    changedCanvas ? `I changed this ${page ? 'page' : 'canvas'}.` : '',
    record.lastMessage?.trim(),
    record.refused ? 'I stopped here, because you didn\'t allow the next step.' : '',
  ].filter(Boolean).join('\n\n') || 'Done.';
}
