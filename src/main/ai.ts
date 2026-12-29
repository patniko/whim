import * as path from 'path';
import * as fs from 'fs';
import { app, net } from 'electron';
import { CopilotClient, RuntimeConnection, type CopilotClientOptions } from '@microsoft/copilot-sdk';
import { EPHEMERAL_STATE_PATH } from './agents/ephemeral-session-fs';
import { defaultModel } from './default-model';
import { getBundledSdkRuntimePaths } from './copilot-runtime-path';
import { startRuntimeClient } from './sdk-runtime-start';
import { disposeAhpHost } from './ahp-host';
import { RecurrenceResult, RecallMatch, Space } from '../shared/types';

export interface ParsedSpace {
  description: string;
  client: string | null;
  due_at: string | null;
  due_at_utc: string | null;
}

let client: CopilotClient | null = null;
let ephemeralClient: CopilotClient | null = null;

const PARSE_SYSTEM_MESSAGE = `You are a space parser. Given user input that may range from a short phrase to a long voice transcript (covering initiatives, goals, overviews, etc.), extract structured fields.
The user's local time when they wrote it is provided. Resolve relative dates from that time, even if it isn't the current time. Dates mean the user's local calendar; a date without a time means 23:59 local time on that day.

Return ONLY a JSON object with these fields (no markdown, no explanation):
- "title": a concise, action-oriented title (max ~10 words) that captures the core space
- "client": the client/company name if mentioned, otherwise null
- "due_at": a human-readable due date/time if mentioned, otherwise null
- "due_at_utc": the due date as ISO 8601 UTC (e.g. "2026-04-21T17:00:00Z") if a date was mentioned, otherwise null

Examples:
Input: "make a powerpoint deck for Acme by Friday"
(Written at: 2026-04-16T10:00:00-07:00, Thursday)
Output: {"title":"Create PowerPoint deck for Acme","client":"Acme","due_at":"Friday","due_at_utc":"2026-04-18T06:59:00Z"}

Input: "I've been thinking about the roadmap for next quarter. We need to align with the Contoso team on their API changes, finalize the migration plan, and get the security audit done before end of month. The main priority is making sure we don't break existing integrations."
(Written at: 2026-04-16T10:00:00-07:00, Thursday)
Output: {"title":"Plan Q3 roadmap and Contoso API alignment","client":"Contoso","due_at":"End of month","due_at_utc":"2026-05-01T06:59:00Z"}

Input: "review the PR"
Output: {"title":"Review the PR","client":null,"due_at":null,"due_at_utc":null}`;

const DATE_SYSTEM_MESSAGE = `You turn what the user typed into a specific date and time.
The user's current local time is provided. Dates mean the user's local calendar; a date without a time means 23:59 local time on that day.

Return ONLY a JSON object (no markdown, no explanation):
{
  "due_at": "human-readable date and time",
  "due_at_utc": "the same as ISO 8601 UTC, or null when the text doesn't name a date"
}`;

const RECURRENCE_SYSTEM_MESSAGE = `You evaluate whether a completed space should recur.
Based on the space's language, decide if this is a recurring task or a one-off.

Return ONLY a JSON object (no markdown, no explanation):
{
  "should_recur": true or false,
  "reasoning": "brief explanation",
  "next_due": "human-readable next date, or null",
  "next_due_utc": "ISO 8601 UTC next date, or null"
}

Examples of recurring spaces:
- "send weekly status update by Monday" → recur, next Monday
- "review PRs before standup every day" → recur, tomorrow
- "file quarterly taxes by April 15" → recur, July 15

Examples of one-off spaces:
- "finish the presentation by Friday" → don't recur
- "buy birthday gift for mom" → don't recur`;

const RECALL_SYSTEM_MESSAGE = `You find semantically similar spaces. Given a new space and a list of past spaces, identify the most relevant past space if any.

Return ONLY a JSON object (no markdown, no explanation):
{
  "match_index": the 0-based index of the most similar past space, or -1 if none are similar enough,
  "confidence": a number from 0.0 to 1.0 indicating similarity,
  "reasoning": "brief explanation"
}

Only match spaces that are genuinely about the same task or topic. Don't match on superficial word overlap.
A confidence below 0.5 means no meaningful match.`;

/** Questions that have no answer yet, each as a function that ends it and deletes its session. */
const asking = new Set<() => Promise<void>>();

/**
 * Ask the model one question and read the JSON it answers with, or null when it
 * answers something else. Rejects when Copilot can't be reached.
 *
 * Every question gets a session of its own, without tools or the prompt meant
 * for coding. That makes it a few hundred tokens instead of many thousands, and
 * deleting it afterwards keeps it out of the CLI's session list.
 */
async function askForJson(instructions: string, question: string, limitMs: number): Promise<Record<string, any> | null> {
  await initInFlight;
  const asked = client;
  if (!asked) throw new Error(lastInitError || 'Copilot is not running.');
  if (!net.isOnline()) throw new Error('This computer is offline.');
  const session = asked.createSession({
    systemMessage: { mode: 'replace', content: instructions },
    tools: { availableTools: [] },
    instructions: { skipCustomInstructions: true },
    model: await defaultModel(),
    permissions: { onRequest: async () => ({ kind: 'reject' as const }) },
  });
  const end = () => session.then(({ sessionId }) => asked.deleteSession(sessionId)).catch(() => {});
  asking.add(end);
  try {
    const answer = (await (await session).sendAndWait({ prompt: question }, limitMs))?.data.content ?? '';
    const json = extractJson(answer);
    if (!json) console.error('[copilot-sdk] The answer was not JSON:', answer);
    return json;
  } finally {
    asking.delete(end);
    await end();
  }
}

/**
 * The bundled native runtime, always hosted in whim's own process. Its files
 * ship with the app, so there is no Copilot CLI to install or select.
 */
interface BundledRuntime {
  connection: RuntimeConnection;
  /** Unpacked runtime entrypoint; null when the app's runtime files are missing. */
  executable: string | null;
}

function bundledRuntime(): BundledRuntime {
  const bundled = getBundledSdkRuntimePaths(app.getAppPath());
  const present = fs.existsSync(bundled.executable) && fs.existsSync(bundled.library);
  return { connection: RuntimeConnection.forInProcess(), executable: present ? bundled.executable : null };
}

function runtimeClientOptions(runtime: BundledRuntime): CopilotClientOptions {
  if (!runtime.executable) {
    throw new Error('The Copilot runtime that comes with whim is missing. Reinstall whim to restore it.');
  }
  // SDK 2.0 requires an explicit mode; 'coding-agent' keeps the CLI-equivalent
  // defaults that SDK 1.x applied implicitly.
  return { mode: 'coding-agent', runtime: runtime.connection };
}

function startClient(started: CopilotClient, runtime: BundledRuntime): Promise<void> {
  return startRuntimeClient(started, runtime.executable ?? undefined);
}

/** In-flight primary init, so concurrent callers share one runtime start. */
let initInFlight: Promise<void> | null = null;

/** Failure reason from the last init attempt; null once one succeeds. */
let lastInitError: string | null = null;

const startListeners: Array<() => void> = [];

/** Run something each time Copilot has started, which can be before or after a workspace opens. */
export function onCopilotStarted(listener: () => void): void {
  startListeners.push(listener);
}

export function initCopilot(): Promise<void> {
  if (initInFlight) return initInFlight;
  if (client) return Promise.resolve();
  initInFlight = doInitCopilot().finally(() => { initInFlight = null; });
  return initInFlight;
}

async function doInitCopilot(): Promise<void> {
  try {
    const runtime = bundledRuntime();
    console.log(`[copilot-sdk] In-process runtime: ${runtime.executable ?? '(runtime files missing)'}`);

    // Remote access is toggled per session via session.rpc.remote.enable();
    // SDK 2.0 needs no client-level opt-in for it.
    client = new CopilotClient(runtimeClientOptions(runtime));
    await startClient(client, runtime);
    lastInitError = null;
    for (const listener of startListeners) listener();
    console.log('[copilot-sdk] Client started');
  } catch (err) {
    console.error('[copilot-sdk] Failed to initialize primary client:', err);
    lastInitError = err instanceof Error ? err.message : String(err);
    if (client) await stopClient(client);
    client = null;
    // The ephemeral client loads the same runtime and would fail identically.
    ephemeralClient = null;
  }
  // The ephemeral client is NOT started here. Most sessions never need it, and
  // every runtime host re-reads credentials (on macOS that can mean another
  // keychain prompt). ensureEphemeralCopilotClient() starts it on first use.
}

export function getCopilotClient(): CopilotClient | null {
  return client;
}

/** Why the runtime failed to start, if it did. */
export function getCopilotInitError(): string | null {
  return lastInitError;
}

/** In-flight ephemeral init, so concurrent ephemeral launches share one spawn. */
let ephemeralInFlight: Promise<CopilotClient | null> | null = null;

/**
 * Returns the dedicated CopilotClient for ephemeral (zero-persistence)
 * sessions, starting it on first use. Ephemeral sessions need their own client
 * because enabling `sessionFs` forces *every* createSession call on that client
 * to supply a `createSessionFsProvider`.
 */
export function ensureEphemeralCopilotClient(): Promise<CopilotClient | null> {
  if (ephemeralClient) return Promise.resolve(ephemeralClient);
  if (ephemeralInFlight) return ephemeralInFlight;
  if (!client) return Promise.resolve(null);
  ephemeralInFlight = startEphemeralClient().finally(() => { ephemeralInFlight = null; });
  return ephemeralInFlight;
}

async function startEphemeralClient(): Promise<CopilotClient | null> {
  let started: CopilotClient | null = null;
  try {
    const runtime = bundledRuntime();
    const ephemeralOpts: CopilotClientOptions = {
      ...runtimeClientOptions(runtime),
      sessionFs: {
        initialCwd: path.resolve('/'),
        sessionStatePath: EPHEMERAL_STATE_PATH,
        conventions: process.platform === 'win32' ? 'windows' : 'posix',
        capabilities: { binary: true },
      },
    };
    started = new CopilotClient(ephemeralOpts);
    await startClient(started, runtime);
    ephemeralClient = started;
    console.log('[copilot-sdk] Ephemeral client started');
    return ephemeralClient;
  } catch (err) {
    console.error('[copilot-sdk] Failed to initialize ephemeral client:', err);
    if (started) await stopClient(started);
    ephemeralClient = null;
    return null;
  }
}

/**
 * Drop runtime state tied to the previous GitHub account after a sign-in or
 * sign-out. Each in-process client has its own auth manager, so the ephemeral
 * client restarts on next use to read the new credentials, and the AHP host
 * admits only the account it started with. The primary client picked up the
 * change itself.
 */
export async function resetAfterAuthChange(): Promise<void> {
  await ephemeralInFlight;
  const ephemeral = ephemeralClient;
  ephemeralClient = null;
  await disposeAhpHost();
  if (ephemeral) await stopClient(ephemeral);
}

export async function listAvailableModels(): Promise<{ id: string; name: string }[]> {
  const { models } = await listModelsDetailed();
  return models;
}

/**
 * List models, reporting *why* the list is empty when it is. The plain
 * {@link listAvailableModels} swallows every failure into `[]`, which left the
 * onboarding screen showing a bare "No models available" with no way to tell a
 * still-starting runtime from a signed-out one.
 *
 * Also self-heals the common startup race: a call that lands before (or during)
 * the first `initCopilot()` waits for it rather than seeing a null client.
 */
export async function listModelsDetailed(): Promise<{ models: { id: string; name: string }[]; error: string | null }> {
  if (initInFlight) {
    try { await initInFlight; } catch { /* error surfaced via lastInitError */ }
  }
  if (!client) {
    try { await initCopilot(); } catch { /* error surfaced via lastInitError */ }
  }
  if (!client) {
    return { models: [], error: lastInitError || 'Copilot is not running. Restart whim to try again.' };
  }
  try {
    // Bypass `client.listModels()`: it caches the first answer for the life of
    // the connection, so it would keep listing the previous account's models
    // after a sign-out or account switch.
    const { models } = await client.rpc.models.list({});
    if (models.length === 0) {
      return { models: [], error: 'Copilot returned no models for this GitHub account.' };
    }
    return { models: models.map(m => ({ id: m.id, name: m.name })), error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { models: [], error: /not authenticated/i.test(message) ? 'Sign in to GitHub to load models.' : message };
  }
}

async function stopClient(stopping: CopilotClient): Promise<void> {
  try {
    const errors = await stopping.stop();
    for (const error of errors) console.error('[copilot-sdk] Runtime cleanup failed:', error);
  } catch (err) {
    console.error('[copilot-sdk] Runtime cleanup failed:', err);
  }
}

export async function shutdownCopilot(): Promise<void> {
  await initInFlight;
  await ephemeralInFlight;
  // The host would stop with its client anyway; disposing first clears our
  // reference and lets attached CLIs disconnect cleanly.
  await disposeAhpHost();
  const stopping = [client, ephemeralClient];
  client = ephemeralClient = null;
  await Promise.all([...asking].map(end => end()));
  // stop() owns session cancellation/disconnection, including the FFI SQLite
  // cleanup workaround. Do not detach sessions before it can abort them.
  await Promise.all(stopping.map(current => current ? stopClient(current) : Promise.resolve()));
  console.log('[copilot-sdk] Shut down');
}

function extractJson(text: string): any | null {
  const match = text.trim().match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

/** A model's UTC timestamp in the form whim stores, or null when it is not a date and time. */
function toUtcTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
  const time = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

/** The user's own clock, so that "tomorrow" means their tomorrow and not the UTC one. */
export function getLocalTimeContext(now = new Date(), label = 'Current local time'): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const offset = -now.getTimezoneOffset();
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const zone = `${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${label}: ${date}T${time}${zone}, ${now.toLocaleDateString('en-US', { weekday: 'long' })} `
    + `(${Intl.DateTimeFormat().resolvedOptions().timeZone})\nIn UTC: ${now.toISOString()}`;
}

/** Look for a due date and a client in what the user wrote, at the time they wrote it. */
export async function parseSpaceWithAI(rawText: string, writtenAt = new Date()): Promise<ParsedSpace> {
  const parsed = await askForJson(PARSE_SYSTEM_MESSAGE,
    `${getLocalTimeContext(writtenAt, 'Written at')}\n\nParse this space:\nInput: "${rawText}"`, 30_000);
  return {
    description: parsed?.title || parsed?.description || rawText,
    client: parsed?.client || null,
    due_at: parsed?.due_at || null,
    due_at_utc: toUtcTimestamp(parsed?.due_at_utc),
  };
}

/** Resolve a natural language date to due_at + due_at_utc */
export async function resolveDateWithAI(dateText: string): Promise<{ due_at: string; due_at_utc: string | null }> {
  const parsed = await askForJson(DATE_SYSTEM_MESSAGE, `${getLocalTimeContext()}\n\nInput: "${dateText}"`, 15_000);
  return { due_at: parsed?.due_at || dateText, due_at_utc: toUtcTimestamp(parsed?.due_at_utc) };
}

export async function evaluateRecurrence(space: {
  raw_text: string | null;
  description: string;
  due_at: string | null;
  due_at_utc: string | null;
  completed_at: string;
}): Promise<RecurrenceResult> {
  const parsed = await askForJson(RECURRENCE_SYSTEM_MESSAGE, `${getLocalTimeContext()}

The user completed this space:
  Original text: "${space.raw_text || space.description}"
  Refined description: "${space.description}"
  Due date: "${space.due_at || 'none'}" (${space.due_at_utc || 'no UTC date'})
  Completed at: "${space.completed_at}"

Should this space recur? If yes, when is the next due date?`, 30_000);

  const next = toUtcTimestamp(parsed?.next_due_utc);
  return {
    should_recur: !!parsed?.should_recur,
    reasoning: parsed?.reasoning || '',
    next_due: parsed?.next_due || null,
    // One from before it was completed can't be right. What the model called it in words still helps.
    next_due_utc: next && new Date(next) > new Date(space.completed_at) ? next : null,
  };
}

export async function findSimilarSpace(newDescription: string, candidates: Space[]): Promise<RecallMatch | null> {
  if (candidates.length === 0) return null;
  const candidateList = candidates.map((c, i) =>
    `${i}. "${c.description}" (status: ${c.status}${c.completed_at ? ', completed: ' + c.completed_at : ''})`
  ).join('\n');
  const parsed = await askForJson(RECALL_SYSTEM_MESSAGE, `New space: "${newDescription}"

Past spaces:
${candidateList}

Find the most semantically similar past space, if any.`, 30_000);

  const matched = candidates[parsed?.match_index];
  if (!matched || !(parsed?.confidence >= 0.5)) return null;
  return {
    space_id: matched.id,
    description: matched.description,
    completed_at: matched.completed_at,
    confidence: parsed!.confidence,
  };
}
