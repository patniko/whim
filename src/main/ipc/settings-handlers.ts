import type { IpcMainInvokeEvent } from 'electron';
import { registerIpcHandler } from './registry';
import * as fs from 'fs';
import * as path from 'path';
import { setAIModel, listAvailableModels, listModelsDetailed, previewSandboxConfig } from '../ai';
import { getCopilotAuthState, signInToGitHub, cancelGitHubSignIn, signOutOfGitHub } from '../copilot-auth';
// `normalizeWebRemoteBindAddresses` and `listWebRemoteInterfaces` no longer
// live in config: bind selections are durable intent resolved at bind time,
// so both moved to ../web/interfaces (imported below).
import { assertConfigSaved, getConfigValue, setConfigValue, getResolvedHotkeys, DEFAULT_PERSONAS, DEFAULT_HOTKEYS, rotateWebRemoteToken, normalizeWebRemotePort, type AgentPersona, type HotkeyConfig } from '../config';
import { listDiscoveredMcpServers } from '../mcp';
import { validateMcpServers, validateCliTools, validateSandboxPolicy } from '../validators';
import { onAutoHideSidePaneChanged, broadcastHotkeysChanged } from '../window-manager';
import { setAutoDownload } from '../update-service';
import { getWebRemoteState, restartWebRemoteServer, sessionStore, syncWebRemoteServer } from '../web/server';
import { listWebRemoteInterfaces, normalizeBindSelections } from '../web/interfaces';
import { readSetting } from '../services/settings';
import { isFontChoice } from '../../shared/fonts';
import { sendToAllWindows } from './typed-handler';
import { listInstalledFonts } from '../services/fonts';

const HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** An explicit edit must not report success when it never reached disk. */
function persisted<A extends unknown[], R>(handler: (event: IpcMainInvokeEvent, ...args: A) => R | Promise<R>) {
  return async (event: IpcMainInvokeEvent, ...args: A): Promise<R> => {
    const result = await handler(event, ...args);
    assertConfigSaved();
    return result;
  };
}

export function registerSettingsHandlers(): void {
  registerIpcHandler('settings:get', (_event, key: string) => readSetting(key));
  registerIpcHandler('fonts:list', () => listInstalledFonts());

  registerIpcHandler('settings:set', persisted(async (_event, key: string, value: string) => {
    if (key === 'theme') {
      setConfigValue('theme', value as 'light' | 'dark' | 'system');
    } else if (key === 'font') {
      if (!isFontChoice(value)) throw new Error('Unknown font selection');
      if (value.startsWith('local:') && !(await listInstalledFonts()).includes(value.slice(6))) {
        throw new Error('The selected font is no longer installed');
      }
      setConfigValue('font', value);
      sendToAllWindows('settings:font-changed', { font: value });
      return value;
    } else if (key === 'model') {
      setConfigValue('model', value);
      await setAIModel(value);
    } else if (key === 'auto_hide_side_pane') {
      const enabled = value === 'true';
      setConfigValue('autoHideSidePane', enabled);
      onAutoHideSidePaneChanged();
    } else if (key === 'auto_download_updates') {
      const enabled = value === 'true';
      setConfigValue('autoDownloadUpdates', enabled);
      setAutoDownload(enabled);
    } else if (key === 'remoteAutoEnable') {
      setConfigValue('remoteAutoEnable', value === 'true');
    } else if (key === 'comment_trigger') {
      const next = value === 'hover-or-caret' ? 'hover-or-caret' : 'caret';
      setConfigValue('commentTrigger', next);
      return next;
    } else if (key === 'quick_start_completed') {
      setConfigValue('quickStartCompleted', value === 'true' || value === '1');
    } else if (key === 'onboarding_tips_seen') {
      setConfigValue('onboardingTipsSeen', value === 'true' || value === '1');
    }
  }));

  registerIpcHandler('web-remote:get-state', async () => {
    return getWebRemoteState();
  });

  registerIpcHandler('web-remote:set-enabled', async (_event, enabled: boolean) => {
    setConfigValue('webRemoteEnabled', enabled === true);
    return syncWebRemoteServer();
  });

  registerIpcHandler('web-remote:set-config', persisted(async (_event, next: unknown) => {
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      return { error: 'invalid payload' };
    }

    const raw = next as {
      port?: unknown;
      selections?: unknown;
      tlsMode?: unknown;
      tlsCertPath?: unknown;
      tlsKeyPath?: unknown;
      allowedHosts?: unknown;
    };
    if (raw.port !== undefined) {
      const port = normalizeWebRemotePort(raw.port);
      if (port !== Number(raw.port)) {
        return { error: 'Port must be between 1024 and 65535.' };
      }
      setConfigValue('webRemotePort', port);
    }

    if (raw.selections !== undefined) {
      if (!Array.isArray(raw.selections) || raw.selections.length === 0) {
        return { error: 'Select at least one network interface.' };
      }
      // Shape validation only — a selected interface that happens to be down
      // right now is still a valid choice and must be preserved.
      setConfigValue('webRemoteBindSelections', normalizeBindSelections(raw.selections));
    }

    if (raw.tlsMode !== undefined) {
      if (raw.tlsMode !== 'auto' && raw.tlsMode !== 'off' && raw.tlsMode !== 'custom') {
        return { error: 'Invalid TLS mode.' };
      }
      if (raw.tlsMode === 'custom' && !(raw.tlsCertPath && raw.tlsKeyPath)) {
        return { error: 'A certificate and key path are required for a custom certificate.' };
      }
      setConfigValue('webRemoteTlsMode', raw.tlsMode);
    }

    if (raw.tlsCertPath !== undefined) {
      setConfigValue('webRemoteTlsCertPath', String(raw.tlsCertPath ?? ''));
    }
    if (raw.tlsKeyPath !== undefined) {
      setConfigValue('webRemoteTlsKeyPath', String(raw.tlsKeyPath ?? ''));
    }

    if (raw.allowedHosts !== undefined) {
      if (!Array.isArray(raw.allowedHosts)) {
        return { error: 'Allowed hosts must be a list.' };
      }
      const hosts = raw.allowedHosts
        .map(host => String(host).trim().toLowerCase())
        .filter(host => host.length > 0 && !/[/\s]/.test(host));
      if (hosts.length !== raw.allowedHosts.filter(host => String(host).trim()).length) {
        return { error: 'Allowed hosts must be bare hostnames, without a scheme or path.' };
      }
      setConfigValue('webRemoteAllowedHosts', [...new Set(hosts)]);
    }

    return restartWebRemoteServer();
  }));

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

  registerIpcHandler('web-remote:list-interfaces', () => {
    return listWebRemoteInterfaces();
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

  registerIpcHandler('personas:save', persisted((_event, personas: unknown) => {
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

      validated.push({
        id, handle, instructions, model, runLocation,
        ...(raw.sandboxed === true ? { sandboxed: true } : {}),
        ...(emoji ? { emoji } : {}),
        ...(raw.sandboxed === true && raw.sandboxPolicyOverride !== undefined
          ? (() => {
              const override = validateSandboxPolicy(raw.sandboxPolicyOverride);
              return override ? { sandboxPolicyOverride: override } : {};
            })()
          : {}),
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

    setConfigValue('personas', validated);
    return { ok: true };
  }));

  // ── MCP Servers ──────────────────────────────────────────
  registerIpcHandler('mcp:list-discovered', () => {
    return listDiscoveredMcpServers();
  });

  registerIpcHandler('mcp:list-custom', () => {
    return getConfigValue('mcpServers') || [];
  });

  registerIpcHandler('mcp:save-custom', persisted((_event, servers: unknown) => {
    const result = validateMcpServers(servers);
    if ('error' in result) return result;
    setConfigValue('mcpServers', result);
    return { ok: true };
  }));

  // ── CLI Tool Definitions ─────────────────────────────────
  registerIpcHandler('cli-tools:list', () => {
    return getConfigValue('cliTools') || [];
  });

  registerIpcHandler('cli-tools:save', persisted((_event, tools: unknown) => {
    const result = validateCliTools(tools);
    if ('error' in result) return result;
    setConfigValue('cliTools', result);
    return { ok: true };
  }));

  // ── Sandbox default policy ───────────────────────────────
  registerIpcHandler('sandbox:get-default', () => {
    return getConfigValue('sandboxDefaultPolicy');
  });

  registerIpcHandler('sandbox:save-default', persisted((_event, policy: unknown) => {
    const validated = validateSandboxPolicy(policy);
    if (!validated) return { error: 'invalid payload' };
    setConfigValue('sandboxDefaultPolicy', validated);
    return { ok: true, policy: validated };
  }));

  // Materializes the runtime-format config.json the same way buildSandboxConfigs
  // does at agent launch, writes it to a stable preview file under userData,
  // and opens it in the OS default editor via shell.openPath. Lets the user
  // see exactly what their policy translates into without spawning an agent.
  registerIpcHandler('sandbox:open-config-preview', async (_event, policy: unknown) => {
    const validated = validateSandboxPolicy(policy);
    if (!validated) return { error: 'invalid payload' };
    try {
      const { app, shell } = await import('electron');
      const previewDir = path.join(app.getPath('userData'), 'sandbox-config', 'preview');
      fs.mkdirSync(previewDir, { recursive: true });
      const previewPath = path.join(previewDir, 'config.json');
      const content = previewSandboxConfig(validated);
      fs.writeFileSync(previewPath, JSON.stringify(content, null, 2));
      const openErr = await shell.openPath(previewPath);
      if (openErr) {
        return { error: `Failed to open preview: ${openErr}` };
      }
      return { ok: true as const, path: previewPath };
    } catch (err: any) {
      return { error: err?.message || 'Failed to materialize sandbox config preview' };
    }
  });

  // ── Hotkeys ─────────────────────────────────────────────
  registerIpcHandler('hotkeys:get', () => {
    return getResolvedHotkeys();
  });

  // Whether the OS actually accepted the global toggle shortcut. The quick-start
  // tour asks the user to press it, so it needs to warn up front (and offer a
  // rebind) when another app is already holding the combo.
  registerIpcHandler('hotkeys:toggle-status', () => {
    const accelerator = getResolvedHotkeys().toggleWindow;
    const { isToggleShortcutRegistered } = require('../main');
    return { accelerator, registered: isToggleShortcutRegistered() as boolean };
  });

  registerIpcHandler('hotkeys:set', persisted((_event, key: string, accelerator: string) => {
    if (!(key in DEFAULT_HOTKEYS)) {
      return { error: `Unknown hotkey: ${key}` };
    }
    if (typeof accelerator !== 'string' || !accelerator.trim()) {
      return { error: 'Accelerator cannot be empty' };
    }
    if (!/^[\x20-\x7e]+$/.test(accelerator)) {
      return { error: 'Shortcut contains a key Electron cannot register. Try pressing the shortcut again.' };
    }

    // Global shortcuts must include a real modifier (not just Shift alone)
    if (key === 'toggleWindow') {
      const parts = accelerator.split('+').map(p => p.trim());
      if (parts.length < 2 || parts.some(part => !part)) {
        return { error: 'Shortcut must include a key in addition to its modifiers.' };
      }
      const modifierNames = ['CommandOrControl', 'Control', 'Command', 'Alt', 'Meta', 'Super', 'Shift'];
      if (modifierNames.includes(parts[parts.length - 1])) {
        return { error: 'Shortcut must include a non-modifier key.' };
      }
      const hasRealModifier = parts.slice(0, -1).some(p =>
        ['CommandOrControl', 'Control', 'Command', 'Alt', 'Meta', 'Super'].includes(p)
      );
      if (!hasRealModifier) {
        return { error: 'Global shortcuts must include a modifier (Ctrl, Cmd, or Alt).' };
      }
    }

    const hotkeyKey = key as keyof HotkeyConfig;
    const previousOverrides = { ...(getConfigValue('hotkeys') || {}) };
    const overrides = { ...previousOverrides };

    // If it matches the default, remove the override instead of storing it
    if (accelerator === DEFAULT_HOTKEYS[hotkeyKey]) {
      delete overrides[hotkeyKey];
    } else {
      overrides[hotkeyKey] = accelerator;
    }
    setConfigValue('hotkeys', overrides);

    // Re-register global shortcut if toggleWindow changed
    if (hotkeyKey === 'toggleWindow') {
      const { registerToggleShortcut } = require('../main');
      const success = registerToggleShortcut(accelerator);
      if (!success) {
        // Revert to previous config state (not just delete override)
        setConfigValue('hotkeys', previousOverrides);
        return { error: `Failed to register shortcut "${accelerator}" — it may be held by another application.` };
      }
    }

    broadcastHotkeysChanged();
    return { ok: true as const };
  }));

  registerIpcHandler('hotkeys:reset', persisted((_event, key?: string) => {
    if (key && !(key in DEFAULT_HOTKEYS)) {
      return { error: `Unknown hotkey: ${key}` };
    }

    const overrides = { ...(getConfigValue('hotkeys') || {}) };
    if (key) {
      delete overrides[key as keyof HotkeyConfig];
    } else {
      // Reset all
      for (const k of Object.keys(overrides)) {
        delete overrides[k as keyof HotkeyConfig];
      }
    }
    setConfigValue('hotkeys', overrides);

    // Re-register global shortcut if toggleWindow was reset
    if (!key || key === 'toggleWindow') {
      const { registerToggleShortcut } = require('../main');
      registerToggleShortcut(DEFAULT_HOTKEYS.toggleWindow);
    }

    broadcastHotkeysChanged();
    return { ok: true as const, hotkeys: getResolvedHotkeys() };
  }));
}
