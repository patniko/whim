import { Notification } from 'electron';
import { registerIpcHandler } from './registry';
import * as fs from 'fs';
import * as path from 'path';
import { setAIModel, listAvailableModels, listModelsDetailed, previewSandboxConfig } from '../ai';
import { getCopilotAuthState, signInToGitHub, cancelGitHubSignIn, signOutOfGitHub } from '../copilot-auth';
import { getConfigValue, setConfigValue, storeConfig, setFocusedSpaceId, getResolvedHotkeys, DEFAULT_PERSONAS, rotateWebRemoteToken, type AgentPersona } from '../config';
import { listDiscoveredMcpServers } from '../mcp';
import { applyNativeTheme } from '../native-theme';
import { validateMcpServers, validateCliTools, validateSandboxPolicy, validateWebRemoteConfig } from '../validators';
import { onAutoHideSidePaneChanged, broadcastHotkeysChanged, openSettingsWindow } from '../window-manager';
import { setAutoDownload } from '../update-service';
import { getWebRemoteState, restartWebRemoteServer, sessionStore, syncWebRemoteServer } from '../web/server';
import { readSetting } from '../services/settings';
import { isFontChoice } from '../../shared/fonts';
import { DEFAULT_HOTKEYS } from '../../shared/hotkeys';
import type { HotkeyConfig, SandboxPolicy } from '../../shared/ipc-contract';
import { sendToAllWindows } from './typed-handler';
import { listInstalledFonts } from '../services/fonts';

const HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const MODIFIERS = new Set(['CommandOrControl', 'Command', 'Control', 'Alt', 'Super', 'Meta', 'Shift']);
const STRONG_MODIFIERS = process.platform === 'darwin' ? '⌘, ⌃ or ⌥' : 'Ctrl, Alt or the Windows key';

/** Why a recorded shortcut can't be used, or null when it can. */
function refuseHotkey(key: keyof HotkeyConfig, accelerator: string): string | null {
  const modifiers = accelerator.split('+');
  const pressed = modifiers.pop() ?? '';
  if (!/^[\x21-\x7e]+$/.test(pressed) || !modifiers.every(part => MODIFIERS.has(part))) {
    return "That key can't be used in a shortcut. Try another one.";
  }
  if (MODIFIERS.has(pressed)) return 'Press another key together with it.';
  if (modifiers.some(part => part !== 'Shift')) return null;
  if (key === 'toggleWindow') return `Add ${STRONG_MODIFIERS}, because this shortcut works in every app.`;
  if (accelerator === 'Tab') return `Add ${STRONG_MODIFIERS}, because Tab moves between controls.`;
  const types = pressed.length === 1 || pressed === 'Plus' || (pressed === 'Space' && key !== 'stopRecording');
  return types ? `Add ${STRONG_MODIFIERS}, so the shortcut doesn't get in the way of typing.` : null;
}

/** main.ts registers the global shortcut with the OS. It loads this file, so it can only be asked for later. */
const mainProcess = () => import('../main');

/**
 * Store the user's shortcuts. With `whenTaken`, the global one is switched
 * first, because only the OS can say whether another app holds it.
 */
async function changeHotkeys(hotkeys: Partial<HotkeyConfig>, whenTaken?: string): Promise<{ ok: true } | { error: string }> {
  const { registerToggleShortcut } = await mainProcess();
  const previous = getResolvedHotkeys().toggleWindow;
  if (whenTaken && !registerToggleShortcut(hotkeys.toggleWindow ?? DEFAULT_HOTKEYS.toggleWindow)) {
    return { error: whenTaken };
  }
  try {
    storeConfig({ hotkeys });
  } catch (error) {
    if (whenTaken) registerToggleShortcut(previous);
    throw error;
  }
  broadcastHotkeysChanged();
  return { ok: true };
}

/** Held so that a click on it is still delivered. */
let shortcutNotice: Notification | null = null;

/** The shortcut is how whim is opened, so starting without it must not go unnoticed. */
export function announceToggleShortcutTaken(): void {
  // The quick start says so itself, next to the shortcut.
  if (!getConfigValue('quickStartCompleted') || !Notification.isSupported()) return;
  shortcutNotice = new Notification({
    title: 'The whim shortcut is not working',
    body: 'Another app is using it. Click to choose a different one.',
  });
  shortcutNotice.on('click', () => openSettingsWindow({ tab: 'hotkeys' }));
  shortcutNotice.show();
}

/**
 * A value whim refuses comes back as `{ error }`, to be shown beside the field.
 * Only an edit that could not be written to disk throws.
 */
export function registerSettingsHandlers(): void {
  registerIpcHandler('settings:get', (_event, key: string) => readSetting(key));
  registerIpcHandler('fonts:list', () => listInstalledFonts());

  registerIpcHandler('settings:set', async (_event, key: string, value: string) => {
    switch (key) {
      case 'theme':
        storeConfig({ theme: value === 'light' || value === 'dark' ? value : 'system' });
        applyNativeTheme();
        break;
      case 'font':
        if (!isFontChoice(value) || (value.startsWith('local:') && !(await listInstalledFonts()).includes(value.slice(6)))) {
          return { error: 'That font is not installed any more. Choose another one.' };
        }
        storeConfig({ font: value });
        sendToAllWindows('settings:font-changed', { font: value });
        break;
      case 'model':
        storeConfig({ model: value || null });
        await setAIModel(value);
        break;
      case 'auto_hide_side_pane':
        storeConfig({ autoHideSidePane: value === 'true' });
        onAutoHideSidePaneChanged();
        break;
      case 'auto_download_updates':
        storeConfig({ autoDownloadUpdates: value === 'true' });
        setAutoDownload(value === 'true');
        break;
      case 'remoteAutoEnable':
        storeConfig({ remoteAutoEnable: value === 'true' });
        break;
      case 'comment_trigger':
        storeConfig({ commentTrigger: value === 'hover-or-caret' ? value : 'caret' });
        break;
      case 'focused_intent':
        setFocusedSpaceId(value || null);
        break;
      case 'quick_start_completed':
        storeConfig({ quickStartCompleted: value === '1' });
        break;
      case 'onboarding_tips_seen':
        storeConfig({ onboardingTipsSeen: value === '1' });
        break;
      default:
        throw new Error(`Unknown setting: ${key}`);
    }
    return { ok: true as const };
  });

  registerIpcHandler('web-remote:get-state', async () => {
    return getWebRemoteState();
  });

  registerIpcHandler('web-remote:set-enabled', async (_event, enabled: boolean) => {
    storeConfig({ webRemoteEnabled: enabled === true });
    return syncWebRemoteServer();
  });

  registerIpcHandler('web-remote:set-config', async (_event, form: unknown) => {
    const config = validateWebRemoteConfig(form);
    if ('error' in config) return config;
    storeConfig(config);
    return restartWebRemoteServer();
  });

  registerIpcHandler('web-remote:regenerate-token', async () => {
    rotateWebRemoteToken();
    // Rotating the bootstrap token must also drop every paired device,
    // otherwise "regenerate" would leave existing browsers logged in.
    sessionStore.revokeAll();
    return restartWebRemoteServer();
  });

  registerIpcHandler('web-remote:revoke-device', async (_event, deviceId: unknown) => {
    if (typeof deviceId === 'string') sessionStore.revoke(deviceId);
    return getWebRemoteState();
  });

  // ── GitHub account ───────────────────────────────────────
  registerIpcHandler('auth:get-state', () => getCopilotAuthState());

  registerIpcHandler('auth:sign-in', (_event, method: unknown) =>
    signInToGitHub(method === 'device-code' ? 'device-code' : 'web', (progress) => {
      sendToAllWindows('auth:sign-in-progress', progress);
    }));

  registerIpcHandler('auth:cancel-sign-in', async () => {
    await cancelGitHubSignIn();
    return { ok: true as const };
  });

  registerIpcHandler('auth:sign-out', () => signOutOfGitHub());

  registerIpcHandler('models:list', async () => {
    return listAvailableModels();
  });

  registerIpcHandler('models:list-detailed', async () => {
    return listModelsDetailed();
  });

  // Agent Personas
  registerIpcHandler('personas:list', () => {
    let personas = (getConfigValue('personas') || []) as AgentPersona[];
    const seeded = getConfigValue('personasSeeded');
    const migratedV2 = getConfigValue('personasMigratedV2');

    // One-time migration of legacy runLocation values from before the
    // cca/cloud rename. Gated by `personasMigratedV2` so it never runs again
    // after the first pass — otherwise a user-saved `runLocation: 'cloud'`
    // would be reverted to `'cca'` on every subsequent list call.
    let migrated = false;
    if (!migratedV2) {
      personas = personas.map(p => {
        if ((p as any).runLocation === 'cloud-sandbox') {
          migrated = true;
          return { ...p, runLocation: 'cloud' as const };
        }
        // Old 'cloud' meant CCA (Copilot Coding Agent) — now 'cca'.
        // The old CCA persona never had ephemeral: true.
        if (p.runLocation === 'cloud' && p.ephemeral !== true) {
          migrated = true;
          return { ...p, runLocation: 'cca' as const };
        }
        return p;
      });
      // Also migrate old default handles
      personas = personas.map(p => {
        if (p.id === 'default-cloud' && p.handle === 'cloud' && p.runLocation === 'cca') {
          migrated = true;
          return { ...p, id: 'default-pr', handle: 'pr', emoji: p.emoji === '☁️' ? '🔀' : p.emoji };
        }
        if (p.id === 'default-sandbox-cloud' && p.handle === 'sandbox-cloud' && p.runLocation === 'cloud') {
          migrated = true;
          return { ...p, id: 'default-cloud', handle: 'cloud', emoji: p.emoji === '📦' ? '☁️' : p.emoji };
        }
        return p;
      });
      if (migrated) setConfigValue('personas', personas);
      setConfigValue('personasMigratedV2', true);
    }

    // One-time top-up: add @sandbox to existing installs that have already
    // been seeded (personasSeeded=true) but predate the demo persona.
    // Brand-new users hit the first-time seed block below, which already
    // contains @sandbox. Users who intentionally delete @sandbox after the
    // top-up are respected because the flag is set after the first attempt.
    const sandboxSeeded = getConfigValue('personasSandboxSeeded');
    if (seeded && !sandboxSeeded) {
      if (!personas.some((p: AgentPersona) => p.handle === 'sandbox')) {
        const def = DEFAULT_PERSONAS.find(p => p.handle === 'sandbox');
        if (def) {
          personas = [def, ...personas];
          setConfigValue('personas', personas);
        }
      }
      setConfigValue('personasSandboxSeeded', true);
    }

    // Same top-up for @artifact, added after @sandbox. Kept as its own flag so
    // a user who deletes one persona doesn't get the other re-added.
    const artifactSeeded = getConfigValue('personasArtifactSeeded');
    if (seeded && !artifactSeeded) {
      if (!personas.some((p: AgentPersona) => p.handle === 'artifact')) {
        const def = DEFAULT_PERSONAS.find(p => p.handle === 'artifact');
        if (def) {
          personas = [def, ...personas];
          setConfigValue('personas', personas);
        }
      }
      setConfigValue('personasArtifactSeeded', true);
    }

    if (!seeded) {
      // One-time seed: merge any defaults whose handle doesn't already exist
      const existing = new Set(personas.map((p: AgentPersona) => p.handle));
      const toAdd = DEFAULT_PERSONAS.filter(d => !existing.has(d.handle));
      const merged = [...toAdd, ...personas];
      setConfigValue('personas', merged);
      setConfigValue('personasSeeded', true);
      // First-time seed includes @sandbox via DEFAULT_PERSONAS, so the
      // existing-install top-up never needs to run for this user.
      setConfigValue('personasSandboxSeeded', true);
      setConfigValue('personasArtifactSeeded', true);
      return merged;
    }

    // After seeding, only guarantee @agent survives
    const hasDefault = personas.some((p: AgentPersona) => p.handle === 'agent');
    if (!hasDefault) {
      const agentDefault = DEFAULT_PERSONAS.find(p => p.handle === 'agent')!;
      const withDefault: AgentPersona[] = [{ ...agentDefault }, ...personas];
      setConfigValue('personas', withDefault);
      return withDefault;
    }
    return personas;
  });

  registerIpcHandler('personas:save', (_event, personas: unknown) => {
    if (!Array.isArray(personas)) return { error: 'invalid payload' };

    const seen = new Set<string>();
    const validated: AgentPersona[] = [];

    for (const p of personas) {
      if (!p || typeof p !== 'object') continue;
      const raw = p as Record<string, unknown>;

      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      const handle = typeof raw.handle === 'string'
        ? raw.handle.trim().replace(/^@/, '').toLowerCase()
        : '';
      const instructions = typeof raw.instructions === 'string'
        ? raw.instructions.trim().slice(0, 2000)
        : '';
      const model = typeof raw.model === 'string' ? raw.model.trim() : '';
      const runLocation = raw.runLocation === 'cca' ? 'cca' as const
        : raw.runLocation === 'cloud' ? 'cloud' as const
        : 'local' as const;

      const emoji = typeof raw.emoji === 'string' ? raw.emoji.trim().slice(0, 8) : '';
      // `canvas` is a boolean or a canvas id, mirroring the `canvas_artifacts`
      // frontmatter field. An id is length-capped rather than pattern-checked:
      // an unknown id falls back to the built-in report canvas at launch, so a
      // typo degrades to the default instead of dropping the capability.
      const canvas = raw.canvas === true
        ? true
        : typeof raw.canvas === 'string' && raw.canvas.trim() && raw.canvas.trim() !== 'false'
          ? raw.canvas.trim().slice(0, 64)
          : undefined;

      if (!id || !HANDLE_RE.test(handle) || !instructions) continue;
      if (seen.has(handle)) continue;
      seen.add(handle);

      let sandboxPolicyOverride: SandboxPolicy | undefined;
      if (raw.sandboxed === true && raw.sandboxPolicyOverride) {
        const policy = validateSandboxPolicy(raw.sandboxPolicyOverride);
        if ('error' in policy) return { error: `@${handle}: ${policy.error}` };
        sandboxPolicyOverride = policy;
      }

      validated.push({
        id, handle, instructions, model, runLocation,
        ...(raw.sandboxed === true ? { sandboxed: true } : {}),
        ...(emoji ? { emoji } : {}),
        ...(sandboxPolicyOverride ? { sandboxPolicyOverride } : {}),
        ...(raw.yolo === true ? { yolo: true } : {}),
        ...(raw.ephemeral === true ? { ephemeral: true } : {}),
        ...(canvas !== undefined ? { canvas } : {}),
      });
    }

    // Protect @agent: ensure it cannot be removed
    const hasAgent = validated.some(p => p.handle === 'agent');
    if (!hasAgent) {
      const existing = (getConfigValue('personas') as AgentPersona[] || []).find((p: AgentPersona) => p.handle === 'agent');
      if (existing) {
        validated.unshift(existing);
      } else {
        const agentDefault = DEFAULT_PERSONAS.find(p => p.handle === 'agent')!;
        validated.unshift({ ...agentDefault });
      }
    }

    storeConfig({ personas: validated });
    return { ok: true };
  });

  // ── MCP Servers ──────────────────────────────────────────
  registerIpcHandler('mcp:list-discovered', () => {
    return listDiscoveredMcpServers();
  });

  registerIpcHandler('mcp:list-custom', () => {
    return getConfigValue('mcpServers') || [];
  });

  registerIpcHandler('mcp:save-custom', (_event, servers: unknown) => {
    const result = validateMcpServers(servers);
    if ('error' in result) return result;
    storeConfig({ mcpServers: result });
    return { ok: true };
  });

  // ── CLI Tool Definitions ─────────────────────────────────
  registerIpcHandler('cli-tools:list', () => {
    return getConfigValue('cliTools') || [];
  });

  registerIpcHandler('cli-tools:save', (_event, tools: unknown) => {
    const result = validateCliTools(tools);
    if ('error' in result) return result;
    storeConfig({ cliTools: result });
    return { ok: true };
  });

  // ── Sandbox default policy ───────────────────────────────
  registerIpcHandler('sandbox:get-default', () => {
    return getConfigValue('sandboxDefaultPolicy');
  });

  registerIpcHandler('sandbox:save-default', (_event, policy: unknown) => {
    const validated = validateSandboxPolicy(policy);
    if ('error' in validated) return validated;
    storeConfig({ sandboxDefaultPolicy: validated });
    return { ok: true, policy: validated };
  });

  // Writes the rules in the form the runtime receives them to a preview file
  // and opens it, so the user can see what a policy means without an agent.
  registerIpcHandler('sandbox:open-config-preview', async (_event, policy: unknown) => {
    const validated = validateSandboxPolicy(policy);
    if ('error' in validated) return validated;
    const { app, shell } = await import('electron');
    const previewPath = path.join(app.getPath('userData'), 'sandbox-config', 'preview', 'config.json');
    try {
      fs.mkdirSync(path.dirname(previewPath), { recursive: true });
      fs.writeFileSync(previewPath, JSON.stringify(previewSandboxConfig(validated), null, 2));
    } catch (err) {
      console.error('[settings] Could not write the sandbox preview:', err);
      return { error: `whim could not write the preview to ${path.dirname(previewPath)}.` };
    }
    const problem = await shell.openPath(previewPath);
    return problem ? { error: `No app could open the preview: ${problem}` } : { ok: true as const, path: previewPath };
  });

  // ── Hotkeys ─────────────────────────────────────────────
  registerIpcHandler('hotkeys:get', () => {
    return getResolvedHotkeys();
  });

  // Whether the OS actually accepted the global toggle shortcut. The quick-start
  // tour asks the user to press it, so it needs to warn up front (and offer a
  // rebind) when another app is already holding the combo.
  registerIpcHandler('hotkeys:toggle-status', async () => ({
    accelerator: getResolvedHotkeys().toggleWindow,
    registered: (await mainProcess()).isToggleShortcutRegistered(),
  }));

  registerIpcHandler('hotkeys:set', async (_event, name: string, accelerator: string) => {
    if (!(name in DEFAULT_HOTKEYS)) throw new Error(`Unknown hotkey: ${name}`);
    const key = name as keyof HotkeyConfig;
    const refused = refuseHotkey(key, accelerator);
    if (refused) return { error: refused };

    const { [key]: _previous, ...others } = getConfigValue('hotkeys');
    return changeHotkeys(
      accelerator === DEFAULT_HOTKEYS[key] ? others : { ...others, [key]: accelerator },
      key === 'toggleWindow' ? 'Another app is using that shortcut. Choose a different one.' : undefined,
    );
  });

  registerIpcHandler('hotkeys:reset', async (_event, name?: string) => {
    const saved = getConfigValue('hotkeys');
    const { toggleWindow, ...others } = saved;
    if (name && name !== 'toggleWindow') {
      const { [name as keyof HotkeyConfig]: _reset, ...kept } = saved;
      return changeHotkeys(kept);
    }
    // Only the global shortcut can be refused, so the rest goes first.
    if (!name) await changeHotkeys(toggleWindow ? { toggleWindow } : {});
    if (!toggleWindow) return { ok: true as const };
    return changeHotkeys(name ? others : {}, 'Another app is using the default shortcut, so yours was kept.');
  });
}
