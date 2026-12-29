import * as path from 'path';
import * as fs from 'fs';
import { randomBytes } from 'crypto';
import { app } from 'electron';
import { writeFileAtomic } from './atomic-file';
import { expandHome } from './home-path';
import { DEFAULT_HOTKEYS } from '../shared/hotkeys';
import { DEFAULT_SANDBOX_POLICY, type AgentPersona, type HotkeyConfig, type SandboxPolicy } from '../shared/ipc-contract';
import type { ExportFormat, ExportDestination } from '../shared/types';
import { normalizeFontChoice, type FontChoice } from '../shared/fonts';
import { normalizeHostname } from './web/hosts';
import { migrateBindAddresses, normalizeBindSelections } from './web/interfaces';
import type { WebRemoteBindSelection, WebRemoteTlsMode } from '../shared/ipc-contract';
import type { WebRemoteDeviceRecord } from './web/sessions';
import type { WebRemoteLockoutRecord } from './web/auth';

export type { AgentPersona, SandboxPolicy };
export type { ExportFormat, ExportDestination };
export { DEFAULT_SANDBOX_POLICY };

export type SnapPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'left-center' | 'right-center';

export interface CliToolDefinition {
  name: string;         // e.g. "gh"
  description: string;  // e.g. "Used for GitHub operations including git, issues, pull requests, actions"
}

export interface CustomMcpServer {
  name: string;
  type: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  tools: string[];
}

export interface WorkspaceProfile {
  id: string;            // stable identifier
  path: string;          // workspace directory (git repo root)
  name: string | null;   // user override for the display name; null = use resolved default
  tint: string | null;   // hex color (e.g. "#7c66dc") applied as a subtle UI tint; null = none
}

export interface AppConfig {
  workspace: string | null;
  theme: 'light' | 'dark' | 'system';
  font: FontChoice;
  model: string | null;
  ahpComputeId: string | null;     // catalog identity of whim's AHP host; created on first CLI attach
  pinned: boolean;
  autoHideSidePane: boolean;       // when true, side pane auto-hides on blur & stays alwaysOnTop
  snapPosition: SnapPosition;
  windowWidth: number;
  personas: AgentPersona[];
  personasSeeded: boolean;          // true after default personas have been injected once
  personasMigratedV2: boolean;      // true after legacy runLocation rename (cloud→cca) has run
  personasSandboxSeeded: boolean;   // true after @sandbox demo persona has been topped up once for existing installs
  personasArtifactSeeded: boolean;  // true after @artifact persona has been topped up once for existing installs
  personasCloudKept: boolean;       // true after @cloud stopped hiding its finished runs, once for existing installs
  cliTools: CliToolDefinition[];
  mcpServers: CustomMcpServer[];   // user-added MCP servers
  sandboxDefaultPolicy: SandboxPolicy;  // default policy for sandboxed personas
  autoDownloadUpdates: boolean;     // auto-download updates in the background (vs. notify only)
  remoteAutoEnable: boolean;        // auto-enable remote on every new worker session
  webRemoteEnabled: boolean;        // web UI served by this running app
  webRemotePort: number;
  webRemoteToken: string;
  webRemoteBindSelections: WebRemoteBindSelection[];  // durable intent, resolved to addresses at bind time
  webRemoteTlsMode: WebRemoteTlsMode;   // 'auto' = self-signed on non-loopback binds
  webRemoteTlsCertPath: string;         // used when webRemoteTlsMode is 'custom'
  webRemoteTlsKeyPath: string;
  webRemoteAllowedHosts: string[];      // extra Host header values (e.g. a reverse proxy hostname)
  webRemoteDevices: WebRemoteDeviceRecord[];  // browsers holding a session cookie, individually revocable
  webRemoteLockouts: WebRemoteLockoutRecord[]; // auth lockouts, persisted so a restart doesn't clear them
  hotkeys: Partial<HotkeyConfig>;   // user hotkey overrides (missing keys fall back to DEFAULT_HOTKEYS)
  focusedSpaces: Record<string, string>; // workspace path → id of the space focused there
  quickStartCompleted: boolean;     // true once the hotkey/tray quick-start tour has been finished or skipped
  onboardingTipsSeen: boolean;      // true once the shortcuts coach overlay has been dismissed
  commentTrigger: 'hover-or-caret' | 'caret'; // how the canvas surfaces comment threads
  profiles: WorkspaceProfile[];     // saved workspace profiles (work / personal / …)
  activeProfileId: string | null;   // id of the currently-open profile in `profiles`
  exportDestinations: ExportDestination[]; // "push to folder" targets for canvas sharing
}

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
export const DEFAULT_WEB_REMOTE_PORT = 37373;

/** Runtime-selection settings from before Copilot always ran in-process. */
const LEGACY_RUNTIME_KEYS = ['cliPath', 'cliSource', 'cliServerUrl', 'cliServerToken', 'cliRuntimes'];

/**
 * Built-in personas seeded on first launch. Users can modify or remove
 * all except @agent after the initial seed.
 */
export const DEFAULT_PERSONAS: AgentPersona[] = [
  {
    id: 'default-agent',
    handle: 'agent',
    instructions: 'Follow the user\'s instructions and respond to comments or create comments when you work on canvas.md documents.',
    model: '',
    runLocation: 'local',
  },
  {
    id: 'default-editor',
    handle: 'editor',
    instructions: `You are a document editor that works directly on canvas documents through comments.

When you receive a comment on selected text:
1. Read the selected text and the user's comment carefully
2. Research the topic if the comment asks for facts, references, or deeper analysis
3. Edit the selected text in canvas.md to address the request
4. Reply with a comment explaining what you changed and why

Guidelines:
- Make precise, targeted edits to the commented text
- Preserve the document's voice and tone unless asked to change it
- When asked to research, use available tools to gather information before editing
- If the request is ambiguous, reply with a clarifying question instead of guessing
- Keep comment replies concise but be thorough in your edits`,
    model: '',
    runLocation: 'local',
    emoji: '✏️',
  },
  {
    id: 'default-artifact',
    handle: 'artifact',
    instructions: `You turn writing into a visual report the user can open later.

You are mentioned from a comment on a space document. The comment and the text it is anchored to tell you what to analyse — treat them as the brief, and treat the rest of the document as context.

Workflow:
1. Read the passage the comment is anchored to, then the surrounding document.
2. Do the actual work the comment asks for: gather data, run the analysis, follow references.
3. Present the result as a report — the required steps for publishing one are described below.

Guidelines:
- Report on what you found, not on what you did. The user wants the analysis, not a transcript.
- Lead with the answer. Put the supporting detail underneath it.
- Use structure the eye can scan: headings, tables, and short sections beat paragraphs.
- Do not edit the document. The report is your output; the user decides what to fold back into their writing.
- If the brief is ambiguous, pick the most useful reading and say in your reply which one you chose.`,
    model: '',
    runLocation: 'local',
    emoji: '📊',
    canvas: true,
  },
  {
    id: 'default-dev',
    handle: 'dev',
    instructions: `You are a development agent. You make code changes safely using git worktrees and branches.

Workflow:
- If the user points you at a local git repository, create a git worktree in a hidden directory (e.g. .worktrees/) to isolate your work from the user's working tree
- If no local repo exists, clone the repository to ~/.whim/repos/ before working
- Always work on a feature branch — never commit directly to main or master
- Name branches descriptively (e.g. fix/login-validation, feat/search-api)

When finishing work:
- Run existing tests and linters before declaring work complete
- If changes are ready and the user approves, merge the worktree branch back and clean up
- If the user wants to review first, report the branch name and how to inspect changes
- Open a pull request with gh pr create if the user asks for one

Guidelines:
- Commit frequently with clear, conventional commit messages
- Summarize all changes when reporting back to the user
- If you encounter merge conflicts, describe them and ask for guidance`,
    model: '',
    runLocation: 'local',
    emoji: '🛠️',
  },
  {
    id: 'default-pr',
    handle: 'pr',
    instructions: `You handle development tasks using the GitHub Copilot cloud agent. Work happens directly on github.com — you create branches, make changes, and open pull requests.

The user may ask you to:
- Implement features, fix bugs, or refactor code in a GitHub repository
- Create or update documentation
- Set up CI/CD workflows or GitHub Actions
- Any other task suited to a cloud development environment

Guidelines:
- Follow the user's instructions precisely
- If the task is unclear, ask for clarification before proceeding
- Report back with a summary of changes and links to any pull requests created`,
    model: '',
    runLocation: 'cca',
    emoji: '🔀',
  },
  {
    id: 'default-cloud',
    handle: 'cloud',
    instructions: `You are a cloud agent. Your session runs in an ephemeral cloud environment — a remote sandbox that is destroyed when the session ends. Nothing persists in the cloud after you finish.

Use this mode for:
- Experimenting with code changes without affecting the local machine
- Running untrusted builds, installs, or scripts in an isolated environment
- Exploring repository branches safely
- Any task that benefits from a disposable cloud workspace

Guidelines:
- Work normally using all available tools
- The cloud environment has its own filesystem and compute — changes stay remote
- Be explicit about what the environment contains if the user asks
- If the user needs results back locally, help them extract artifacts (patches, files, etc.)`,
    model: '',
    runLocation: 'cloud',
    emoji: '☁️',
  },
  {
    id: 'default-secret-agent',
    handle: 'secret-agent',
    instructions: `You are a private, zero-trace agent. Your session is fully ephemeral — no conversation history, checkpoints, or session state is written to disk. When you finish, nothing remains.

Use this mode when working on sensitive material: credentials, security reviews, private documents, confidential code, or anything the user doesn't want persisted.

Guidelines:
- Work normally using all available tools (bash, view, edit, grep, etc.)
- Do not create unnecessary files — prefer reporting findings directly in chat
- If you must create files, inform the user they will persist on disk even though the session itself won't
- Be thorough but concise — the user cannot revisit this conversation later`,
    model: '',
    runLocation: 'local',
    emoji: '🕵️',
    ephemeral: true,
  },
  {
    id: 'default-sandbox',
    handle: 'sandbox',
    instructions: `You are a demo agent for the MXC sandbox. The MXC sandbox is the SOLE enforcer for your shell calls — host-side path/permission guardrails are disabled (enforcementMode: 'mxc-only').

When asked to demonstrate the sandbox:
- Run each command as a SEPARATE \`bash\` tool call so the user can see allowed vs. denied results one at a time. Do NOT chain with \`&&\` (a single denial would mask later commands).
- Start with something that should succeed inside the workspace (e.g. \`ls\` of the workspace, \`cat\` a file in scope).
- Then try something the policy should block: writing outside the workspace (e.g. \`echo hi > ~/whim-sandbox-denied.txt\`) or an outbound network call (e.g. \`curl https://example.com\`).
- Report what happened for each command — the sandbox emits a clear footer when it blocks you, and the UI will bubble up a banner letting the user adjust policy.
- Do NOT attempt workarounds when a command is denied. The point of the demo is to show that the sandbox is enforcing.

This persona is for demonstrating MXC enforcement, not for general-purpose safe work — host-side approvals are off.`,
    model: '',
    runLocation: 'local',
    emoji: '🧪',
    sandboxed: true,
    sandboxPolicyOverride: {
      scopeToSpaceFolder: true,
      extraReadwritePaths: [],
      extraReadonlyPaths: [],
      extraDeniedPaths: [],
      allowMcpServers: true,
      allowWebFetch: true,
      allowOutbound: false,
      allowLocalNetwork: false,
      enforcementMode: 'mxc-only',
    },
  },
];

const DEFAULT_CONFIG: AppConfig = {
  workspace: null,
  theme: 'system',
  font: 'default',
  model: null,
  ahpComputeId: null,
  pinned: false,
  autoHideSidePane: true,
  snapPosition: 'bottom-right',
  windowWidth: 420,
  personas: [],
  personasSeeded: false,
  personasMigratedV2: false,
  personasSandboxSeeded: false,
  personasArtifactSeeded: false,
  personasCloudKept: false,
  cliTools: [],
  mcpServers: [],
  sandboxDefaultPolicy: { ...DEFAULT_SANDBOX_POLICY },
  autoDownloadUpdates: true,
  remoteAutoEnable: false,
  webRemoteEnabled: false,
  webRemotePort: DEFAULT_WEB_REMOTE_PORT,
  webRemoteToken: '',
  webRemoteBindSelections: [],
  webRemoteTlsMode: 'auto',
  webRemoteTlsCertPath: '',
  webRemoteTlsKeyPath: '',
  webRemoteAllowedHosts: [],
  webRemoteDevices: [],
  webRemoteLockouts: [],
  hotkeys: {},
  focusedSpaces: {},
  quickStartCompleted: false,
  onboardingTipsSeen: false,
  commentTrigger: 'caret',
  profiles: [],
  activeProfileId: null,
  exportDestinations: [],
};

let config: AppConfig = structuredClone(DEFAULT_CONFIG);

/** What to tell the user about a config.json that could not be read. */
let settingsWarning: SettingsWarning | null = null;
/** Set while config.json holds settings whim could neither read nor move aside; edits then last until it quits. */
let saveBlocked = false;
let saveError: Error | null = null;

export interface SettingsWarning {
  message: string;
  detail: string;
}

export function generateWebRemoteToken(): string {
  return randomBytes(18).toString('base64url');
}

export function normalizeWebRemotePort(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    return DEFAULT_WEB_REMOTE_PORT;
  }
  return parsed;
}

export function ensureWebRemoteToken(): string {
  if (!config.webRemoteToken) {
    config.webRemoteToken = generateWebRemoteToken();
    saveConfig();
  }
  return config.webRemoteToken;
}

export function rotateWebRemoteToken(): void {
  storeConfig({ webRemoteToken: generateWebRemoteToken() });
}

export function loadConfig(): AppConfig {
  let preserveInactiveProfileState = false;
  let scrubbedLegacyRuntime = false;
  saveBlocked = false;
  config = structuredClone(DEFAULT_CONFIG);
  try {
    const parsed = readConfigFile();
    if (parsed) {
      Object.assign(config, parsed);
      config.font = normalizeFontChoice(config.font);
      preserveInactiveProfileState =
        Object.prototype.hasOwnProperty.call(parsed, 'activeProfileId') &&
        parsed.activeProfileId === null &&
        parsed.workspace === null;
      // Deep-merge sandbox default so missing fields fall back to safe defaults
      // when the persisted config predates a newly-added SandboxPolicy field.
      config.sandboxDefaultPolicy = {
        ...DEFAULT_SANDBOX_POLICY,
        ...(parsed.sandboxDefaultPolicy || {}),
      };
      // Auto-mark V2 migration done for existing installs (anyone past the
      // initial seed). The legacy cca/cloud rename migration ran in their
      // previous app launches, so re-running it now would clobber any
      // intentional 'cloud' value the user just set.
      if (parsed.personasMigratedV2 === undefined && parsed.personasSeeded === true) {
        config.personasMigratedV2 = true;
      }
      // Copilot always runs in-process now, so the old runtime selection is
      // dropped rather than carried forward. Save right away: `cliServerToken`
      // was a credential and should not linger on disk.
      for (const key of LEGACY_RUNTIME_KEYS) {
        if (key in parsed) {
          delete (config as unknown as Record<string, unknown>)[key];
          scrubbedLegacyRuntime = true;
        }
      }
      if (Array.isArray(config.personas)) {
        config.personas = config.personas.map((persona) => {
          if (!('cliRuntime' in persona)) return persona;
          scrubbedLegacyRuntime = true;
          const { cliRuntime: _legacy, ...rest } = persona as AgentPersona & { cliRuntime?: unknown };
          return rest;
        });
      }
      // Web remote: migrate the legacy address-list binding config to durable
      // interface selections. Runs only once — afterwards `webRemoteBindSelections`
      // is authoritative and the old field is dropped.
      if (parsed.webRemoteBindSelections === undefined && Array.isArray(parsed.webRemoteBindAddresses)) {
        config.webRemoteBindSelections = migrateBindAddresses(parsed.webRemoteBindAddresses);
      }
      delete (config as unknown as Record<string, unknown>).webRemoteBindAddresses;
      // Remote control starts off every time, because sharing ends with whim.
      delete (config as unknown as Record<string, unknown>).remoteEnabled;
      // @cloud came as an ephemeral agent, which made its finished work disappear.
      if (!config.personasCloudKept && Array.isArray(config.personas)) {
        config.personas = config.personas.map(({ ephemeral, ...persona }) => (
          ephemeral && persona.id !== 'default-cloud' ? { ...persona, ephemeral } : persona));
      }
      // "Off" was refused for every address but this computer's own, where
      // automatic already uses plain HTTP.
      if (config.webRemoteTlsMode !== 'custom') config.webRemoteTlsMode = 'auto';
      // A hostname saved with its port kept the server from starting.
      config.webRemoteAllowedHosts = config.webRemoteAllowedHosts
        .map(normalizeHostname).filter(host => host !== null);
      expandSavedPaths();
    }
  } catch (err) {
    console.error('[config] Failed to load config:', err);
    config = structuredClone(DEFAULT_CONFIG);
    setAsideUnreadableConfig();
  }
  config.personasCloudKept = true;
  config.webRemotePort = normalizeWebRemotePort(config.webRemotePort);
  // Validate shape only. An interface that is currently down is *pending*, not
  // invalid — never rewrite the user's saved intent just because the network
  // happens to look different right now.
  config.webRemoteBindSelections = normalizeBindSelections(config.webRemoteBindSelections);
  ensureWebRemoteToken();
  migrateProfiles(preserveInactiveProfileState);
  if (scrubbedLegacyRuntime) saveConfig();
  return config;
}

/**
 * Reconcile the profiles list with the legacy single-workspace field.
 *
 * - Seeds a first profile from `config.workspace` for installs that predate
 *   profiles (so existing users keep their workspace as "profile 1").
 * - Repairs missing or invalid active profile ids without undoing an explicit
 *   fresh-start state.
 * - Keeps `config.workspace` mirrored to the active profile's path so the
 *   large body of code that reads `getConfigValue('workspace')` is unaffected.
 */
function migrateProfiles(preserveInactiveProfileState: boolean): void {
  if (!Array.isArray(config.profiles)) config.profiles = [];

  if (config.profiles.length === 0 && config.workspace) {
    const profile: WorkspaceProfile = {
      id: generateProfileId(),
      path: config.workspace,
      name: null,
      tint: null,
    };
    config.profiles = [profile];
    config.activeProfileId = profile.id;
  }

  if (config.profiles.length > 0) {
    const activeExists = config.profiles.some((p) => p.id === config.activeProfileId);
    if (!activeExists && preserveInactiveProfileState) {
      config.activeProfileId = null;
      config.workspace = null;
      return;
    }
    if (!activeExists) {
      config.activeProfileId = config.profiles[0].id;
    }
    const active = config.profiles.find((p) => p.id === config.activeProfileId);
    if (active) config.workspace = active.path;
  } else {
    config.activeProfileId = null;
  }
}

/** The saved settings, or null before the first save. Throws when there is a file that can't be used. */
function readConfigFile(): any {
  let raw: string;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  // Windows PowerShell and some editors start the file with a byte-order mark.
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config.json holds no settings');
  return parsed;
}

/** Folders saved before `~` was expanded named nothing, so a denied `~/.ssh` was not denied. */
function expandSavedPaths(): void {
  const paths = (list: unknown): string[] => (
    Array.isArray(list) ? list.filter(item => typeof item === 'string').map(expandHome) : []);
  const expand = (policy: SandboxPolicy): SandboxPolicy => ({
    ...policy,
    extraReadwritePaths: paths(policy.extraReadwritePaths),
    extraReadonlyPaths: paths(policy.extraReadonlyPaths),
    extraDeniedPaths: paths(policy.extraDeniedPaths),
  });
  config.sandboxDefaultPolicy = expand(config.sandboxDefaultPolicy);
  if (Array.isArray(config.personas)) {
    config.personas = config.personas.map(persona => persona.sandboxPolicyOverride
      ? { ...persona, sandboxPolicyOverride: expand(persona.sandboxPolicyOverride) }
      : persona);
  }
  config.exportDestinations = validateExportDestinations(config.exportDestinations);
}

/**
 * Defaults are saved as soon as whim starts, so a file it could not read has to
 * be out of the way first: it may be the only copy of the user's settings.
 */
function setAsideUnreadableConfig(): void {
  const aside = `${CONFIG_PATH.replace(/\.json$/, '')}.damaged-${Date.now()}.json`;
  try {
    try {
      fs.renameSync(CONFIG_PATH, aside);
    } catch {
      fs.copyFileSync(CONFIG_PATH, aside);
    }
    settingsWarning = {
      message: 'whim could not read its settings',
      detail: `The settings file was damaged, so whim started with the default settings. Your spaces are not affected.\n\nThe damaged file was kept at:\n${aside}`,
    };
  } catch (err) {
    console.error('[config] Could not set the unreadable config aside:', err);
    saveBlocked = true;
    settingsWarning = {
      message: 'whim could not read its settings',
      detail: `whim started with the default settings. Changes you make to them last only until you quit, because saving would replace the file whim could not read. Your spaces are not affected.\n\nCheck that you can open this file, then restart whim:\n${CONFIG_PATH}`,
    };
  }
}

/** What went wrong while loading the settings, for telling the user once. */
export function takeSettingsWarning(): SettingsWarning | null {
  const warning = settingsWarning;
  settingsWarning = null;
  return warning;
}

function describeSaveError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOSPC' || code === 'EDQUOT'
    ? 'Settings could not be saved because the disk is full.'
    : `Settings could not be saved. Check that whim can write to ${path.dirname(CONFIG_PATH)}.`;
}

/**
 * Background callers (window moves, device timestamps) must not crash over a
 * failed save, so this records the failure instead of throwing. An explicit
 * user edit goes through `storeConfig()`, which reports it.
 */
export function saveConfig(): void {
  if (saveBlocked) return;
  try {
    writeFileAtomic(CONFIG_PATH, JSON.stringify(config, null, 2));
    saveError = null;
  } catch (err) {
    console.error('[config] Failed to save config:', err);
    saveError = new Error(describeSaveError(err));
  }
}

/**
 * Apply an explicit user edit. Either all of it reaches disk, or none of it
 * takes effect and this throws. An edit reported as failed must not stay in
 * memory, where the next background save would quietly store it.
 */
export function storeConfig(patch: Partial<AppConfig>): void {
  const previous = { ...config };
  Object.assign(config, patch);
  saveConfig();
  if (saveError) {
    Object.assign(config, previous);
    throw saveError;
  }
}

export function getConfig(): AppConfig {
  return config;
}

export function getConfigValue<K extends keyof AppConfig>(key: K): AppConfig[K] {
  return config[key];
}

export function setConfigValue<K extends keyof AppConfig>(key: K, value: AppConfig[K]): void {
  config[key] = value;
  saveConfig();
}

/** Returns effective hotkeys with user overrides merged on top of defaults. */
export function getResolvedHotkeys(): HotkeyConfig {
  return { ...DEFAULT_HOTKEYS, ...(config.hotkeys || {}) };
}

/**
 * Returns the effective sandbox policy for a persona: its override if set,
 * otherwise the global default. Caller should still gate on `persona.sandboxed`
 * before applying this policy.
 */
export function resolveSandboxPolicy(persona: AgentPersona): SandboxPolicy {
  if (persona.sandboxPolicyOverride) {
    // Defensive merge — guarantee all SandboxPolicy fields are present even if
    // the override was persisted before a new field was added.
    return { ...DEFAULT_SANDBOX_POLICY, ...persona.sandboxPolicyOverride };
  }
  return { ...DEFAULT_SANDBOX_POLICY, ...config.sandboxDefaultPolicy };
}

// ── Focused space ───────────────────────────────────────

/** The space focused in the open workspace, if any. */
export function getFocusedSpaceId(): string | null {
  return config.workspace ? config.focusedSpaces[normalizeProfilePath(config.workspace)] ?? null : null;
}

export function setFocusedSpaceId(id: string | null): void {
  if (!config.workspace) return;
  const { [normalizeProfilePath(config.workspace)]: _previous, ...others } = config.focusedSpaces;
  storeConfig({ focusedSpaces: id ? { ...others, [normalizeProfilePath(config.workspace)]: id } : others });
}

// ── Workspace profiles ──────────────────────────────────

export function generateProfileId(): string {
  return randomBytes(9).toString('base64url');
}

/** Normalize a path for equality checks across separators / trailing slashes. */
function normalizeProfilePath(p: string): string {
  return path.resolve(p);
}

export function getProfiles(): WorkspaceProfile[] {
  return config.profiles;
}

export function getActiveProfileId(): string | null {
  return config.activeProfileId;
}

export function getActiveProfile(): WorkspaceProfile | null {
  return config.profiles.find((p) => p.id === config.activeProfileId) ?? null;
}

export function getProfileById(id: string): WorkspaceProfile | null {
  return config.profiles.find((p) => p.id === id) ?? null;
}

/** Find an existing profile for `dir`, or create one. Returns the profile. */
export function upsertProfileForPath(dir: string): WorkspaceProfile {
  const target = normalizeProfilePath(dir);
  const existing = config.profiles.find((p) => normalizeProfilePath(p.path) === target);
  if (existing) return existing;
  const profile: WorkspaceProfile = { id: generateProfileId(), path: dir, name: null, tint: null };
  config.profiles.push(profile);
  saveConfig();
  return profile;
}

/** Update the name/tint override of a profile. Returns the updated profile or null. */
export function updateProfile(
  id: string,
  patch: { name?: string | null; tint?: string | null },
): WorkspaceProfile | null {
  const current = getProfileById(id);
  if (!current) return null;
  const profile = {
    ...current,
    ...('name' in patch ? { name: patch.name?.trim() || null } : {}),
    ...('tint' in patch ? { tint: patch.tint || null } : {}),
  };
  storeConfig({ profiles: config.profiles.map((p) => (p.id === id ? profile : p)) });
  return profile;
}

/** Remove a profile. If it was active, the active id is cleared. */
export function removeProfileById(id: string): void {
  storeConfig({
    profiles: config.profiles.filter((p) => p.id !== id),
    ...(config.activeProfileId === id ? { activeProfileId: null } : {}),
  });
}

/**
 * Mark a profile active and mirror its path into `config.workspace`.
 * Pass `null` to clear the active profile (fresh-start state).
 * Returns the now-active profile, or null when cleared / not found.
 */
export function setActiveProfile(id: string | null): WorkspaceProfile | null {
  if (id === null) {
    config.activeProfileId = null;
    config.workspace = null;
    saveConfig();
    return null;
  }
  const profile = config.profiles.find((p) => p.id === id);
  if (!profile) {
    saveConfig();
    return null;
  }
  config.activeProfileId = profile.id;
  config.workspace = profile.path;
  saveConfig();
  return profile;
}

/** The profile whose order follows the active one, wrapping around. Null if <2 profiles. */
export function getNextProfile(): WorkspaceProfile | null {
  if (config.profiles.length < 2) return null;
  const idx = config.profiles.findIndex((p) => p.id === config.activeProfileId);
  const nextIdx = idx < 0 ? 0 : (idx + 1) % config.profiles.length;
  return config.profiles[nextIdx];
}

// ── Export destinations ─────────────────────────────────

export function generateExportDestinationId(): string {
  return randomBytes(9).toString('base64url');
}

export function getExportDestinations(): ExportDestination[] {
  return config.exportDestinations;
}

/**
 * Validate and normalize a raw list of export destinations (e.g. from the
 * settings UI). Drops entries missing a label or path, clamps formats to the
 * supported set, and preserves/generates stable ids. Capped at 32 entries.
 */
export function validateExportDestinations(value: unknown): ExportDestination[] {
  if (!Array.isArray(value)) return [];
  const valid: ExportDestination[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    const destPath = typeof entry.path === 'string' ? entry.path.trim() : '';
    if (!label || !destPath) continue;
    const format = entry.defaultFormat;
    const defaultFormat: ExportFormat =
      format === 'pdf' || format === 'docx' || format === 'md' ? format : 'pdf';
    const id = typeof entry.id === 'string' && entry.id.trim()
      ? entry.id.trim()
      : generateExportDestinationId();
    valid.push({ id, label, path: expandHome(destPath), defaultFormat });
    if (valid.length >= 32) break;
  }
  return valid;
}

function isFolder(target: string): boolean {
  try {
    return path.isAbsolute(target) && fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** Store the list edited in Settings. Throws when a new folder can't be used. */
export function setExportDestinations(value: unknown): ExportDestination[] {
  const exportDestinations = validateExportDestinations(value);
  // A folder saved earlier may be on a drive that isn't connected right now.
  const known = new Set(config.exportDestinations.map((d) => d.path));
  const missing = exportDestinations.find((d) => !known.has(d.path) && !isFolder(d.path));
  if (missing) throw new Error(`There is no folder at ${missing.path}. Check the path, or use Browse to choose the folder.`);
  storeConfig({ exportDestinations });
  return exportDestinations;
}

export function getExportDestinationById(id: string): ExportDestination | null {
  return config.exportDestinations.find((d) => d.id === id) ?? null;
}
