// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsHost } from '../app';
import { DEFAULT_HOTKEYS } from '../../shared/hotkeys';
import { DEFAULT_SANDBOX_POLICY, type AgentPersona, type ProfilesState, type WebRemoteState } from '../../shared/ipc-contract';
import { trackSettingWrites } from '../save-lifecycle';
import { mountSettings } from './controls';

const agent: AgentPersona = { id: 'default-agent', handle: 'agent', instructions: 'Help.', model: '', runLocation: 'local' };
const dev: AgentPersona = {
  id: 'dev', handle: 'dev', instructions: 'Write code.', model: 'retired-model', runLocation: 'local', sandboxed: true, ephemeral: true,
};
const loopback = { kind: 'address', address: '127.0.0.1' } as const;
const webState: WebRemoteState = {
  enabled: true, running: true, port: 37373, token: 'first-token', selections: [loopback],
  bindings: [{ selection: loopback, label: 'lo0', scope: 'loopback', state: 'listening', addresses: ['127.0.0.1'], detail: null }],
  interfaces: [
    { name: 'lo0', address: '127.0.0.1', family: 'IPv4', internal: true, scope: 'loopback', label: 'lo0' },
    { name: 'en0', address: '192.168.1.5', family: 'IPv4', internal: false, scope: 'private', label: 'en0' },
  ],
  urls: ['http://127.0.0.1:37373/desktop/?token=first-token'], qrDataUrl: 'data:image/png;base64,AA', error: null,
  tls: { mode: 'custom', active: true, fingerprint: 'AA:BB', expiresAt: '2020-03-12T00:00:00.000Z', error: null },
  tlsCertPath: '/certs/cert.pem', tlsKeyPath: '/certs/key.pem', allowedHosts: ['whim.example.com'], devices: [], activity: [],
};

const ok = () => vi.fn().mockResolvedValue({ ok: true });

function fixture(tab: string, overrides: Record<string, unknown> = {}) {
  vi.stubGlobal('localStorage', { getItem: () => tab, setItem: vi.fn() });
  const raw = {
    getSetting: vi.fn().mockResolvedValue(null),
    setSetting: ok(),
    listInstalledFonts: vi.fn().mockResolvedValue([]),
    onFontChanged: vi.fn(),
    onUpdateStateChanged: vi.fn(),
    getUpdateState: vi.fn().mockResolvedValue({ status: 'idle' }),
    listExportDestinations: vi.fn().mockResolvedValue([]),
    listCustomMcp: vi.fn().mockResolvedValue([]),
    listDiscoveredMcp: vi.fn().mockResolvedValue([]),
    listCliTools: vi.fn().mockResolvedValue([]),
    saveExportDestinations: ok(),
    saveCustomMcp: ok(),
    saveCliTools: ok(),
    listModelsDetailed: vi.fn().mockResolvedValue({ models: [{ id: 'gpt-5', name: 'GPT-5' }], error: null }),
    listPersonas: vi.fn().mockResolvedValue([agent, dev]),
    savePersonas: ok(),
    getSandboxDefaultPolicy: vi.fn().mockResolvedValue(DEFAULT_SANDBOX_POLICY),
    saveSandboxDefaultPolicy: ok(),
    getAuthState: vi.fn().mockResolvedValue({ signedIn: false, login: null, host: null, source: null }),
    onAuthChanged: vi.fn(),
    onSignInProgress: vi.fn(),
    updateProfile: ok(),
    removeProfile: ok(),
    setHotkey: ok(),
    resetHotkeys: ok(),
    getToggleShortcutStatus: vi.fn().mockResolvedValue({ registered: true }),
    getWebRemoteState: vi.fn().mockResolvedValue(webState),
    setWebRemoteConfig: vi.fn().mockResolvedValue(webState),
    regenerateWebRemoteToken: vi.fn().mockResolvedValue({ ...webState, token: 'second-token' }),
    ...overrides,
  };
  const settingsOverlay = document.createElement('div');
  document.body.append(settingsOverlay);
  const tracked = trackSettingWrites(raw as unknown as SettingsHost['whimAPI']);
  const host = {
    settingsOverlay,
    whimAPI: tracked.api,
    currentWorkspacePath: null,
    currentHotkeys: { ...DEFAULT_HOTKEYS } as Record<string, string>,
    profilesState: null as ProfilesState | null,
    closeSettings: vi.fn(),
    updateWorkspaceDisplay: vi.fn(),
    loadThemeSetting: vi.fn().mockResolvedValue(undefined),
    refreshProfiles: vi.fn().mockResolvedValue(undefined),
    loadHotkeys: vi.fn().mockResolvedValue(undefined),
  };
  const controller = mountSettings(host as SettingsHost);
  return { raw, tracked, host, controller };
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const byText = (selector: string, text: string) => (
  [...document.querySelectorAll<HTMLElement>(selector)].find(node => node.textContent!.includes(text))!);
const labelled = <T extends HTMLElement = HTMLInputElement>(text: string) => {
  const label = byText('label', text) as HTMLLabelElement;
  return (label.htmlFor ? document.getElementById(label.htmlFor) : label.querySelector('input')) as T;
};
function type(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  control.value = value;
  control.dispatchEvent(new Event('input', { bubbles: true }));
  control.dispatchEvent(new Event('change', { bubbles: true }));
}
const statusText = () => $('#settings-status').textContent;
const press = (key: string, init: KeyboardEventInit = {}) => (
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })));

beforeEach(() => {
  document.body.replaceChildren();
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('list forms', () => {
  it('keep a failed save open until it works or is cancelled', async () => {
    const { raw, tracked, controller } = fixture('tools');
    await controller.refresh();
    raw.saveCliTools.mockRejectedValueOnce(new Error("Error invoking remote method 'cli-tools:save': Error: The disk is full."));
    $('#cli-tool-add-btn').click();
    type(labelled('Command'), 'gh');
    type(labelled('When to use it'), 'GitHub');
    $('.persona-form .persona-form-save').click();
    await vi.waitFor(() => expect($('.persona-form .persona-form-error').textContent).toBe('The disk is full.'));

    // The form still has the edits, so it is what holds the window open.
    await expect(tracked.flush()).resolves.toBeUndefined();
    expect(() => controller.assertClean()).toThrow('Save or cancel');
    byText('.persona-form button', 'Cancel').click();
    expect(() => controller.assertClean()).not.toThrow();
    expect($('.persona-form')).toBeNull();

    $('#cli-tool-add-btn').click();
    type(labelled('Command'), 'docker');
    type(labelled('When to use it'), 'Containers');
    $('.persona-form .persona-form-save').click();
    await vi.waitFor(() => expect(raw.saveCliTools).toHaveBeenLastCalledWith([{ name: 'docker', description: 'Containers' }]));
  });

  it('are not replaced or lost while they have edits', async () => {
    const tools = [{ name: 'gh', description: 'GitHub' }, { name: 'docker', description: 'Containers' }];
    const { controller } = fixture('tools', { listCliTools: vi.fn().mockResolvedValue(tools) });
    await controller.refresh();
    $('[aria-label="Edit gh"]').click();
    type(labelled('When to use it'), 'GitHub issues');
    $('[aria-label="Edit docker"]').click();
    expect(statusText()).toContain('Save or cancel');
    $('[aria-label="Remove docker"]').click();
    await controller.refresh();
    expect(labelled('When to use it').value).toBe('GitHub issues');
  });

  it('show an MCP server as the line it was typed as', async () => {
    const server = { name: 'files', type: 'stdio', command: 'npx', args: ['-y', 'server', 'My Files'], tools: ['*'] };
    const { controller } = fixture('tools', { listCustomMcp: vi.fn().mockResolvedValue([server]) });
    await controller.refresh();
    expect($('#mcp-custom-list .mcp-card-meta').textContent).toBe("stdio · npx -y server 'My Files'");
  });
});

describe('agents', () => {
  async function open(handle: string, overrides?: Record<string, unknown>) {
    const mounted = fixture('general', overrides);
    await mounted.controller.refresh({ agent: handle });
    return mounted;
  }
  const save = () => $('.persona-form .persona-form-save').click();

  it('opens at the agent it was asked for and keeps a model that is not offered any more', async () => {
    const { raw } = await open('dev');
    expect($('.agent-list-item[aria-current]').textContent).toContain('@dev');
    expect(labelled<HTMLSelectElement>('Model').selectedOptions[0].textContent).toBe('retired-model (not available)');
    type(labelled<HTMLTextAreaElement>('Instructions'), 'Write good code.');
    save();
    await vi.waitFor(() => expect(raw.savePersonas).toHaveBeenCalled());
    expect(raw.savePersonas.mock.calls[0][0][1]).toMatchObject({ model: 'retired-model', instructions: 'Write good code.' });
  });

  it('keeps the sandbox and history options while another run location is tried', async () => {
    const { raw } = await open('dev');
    const location = labelled<HTMLSelectElement>('Runs on');
    type(location, 'cca');
    expect($('.persona-sandbox-row').classList.contains('hidden')).toBe(true);
    type(location, 'local');
    save();
    await vi.waitFor(() => expect(raw.savePersonas).toHaveBeenCalled());
    expect(raw.savePersonas.mock.calls[0][0][1]).toMatchObject({ sandboxed: true, ephemeral: true });
  });

  it('adds an agent only once it is saved', async () => {
    const { raw } = await open('dev');
    $('#persona-add-btn').click();
    expect(byText('.agent-list-item', 'New agent')).toBeDefined();
    save();
    expect($('.persona-form .persona-form-error').textContent).toContain('for the name');
    byText('.persona-form button', 'Cancel').click();
    expect(document.querySelectorAll('.agent-list-item')).toHaveLength(2);
    expect(raw.savePersonas).not.toHaveBeenCalled();
  });

  it('says why another agent can not be opened while there are edits', async () => {
    await open('dev');
    type(labelled<HTMLTextAreaElement>('Instructions'), 'Unsaved');
    byText('.agent-list-item', '@agent').click();
    expect(statusText()).toContain('Save or cancel');
    expect(labelled<HTMLTextAreaElement>('Instructions').value).toBe('Unsaved');
  });

  it('deletes an agent only after asking', async () => {
    const { raw } = await open('dev');
    byText('.persona-form button', 'Delete').click();
    byText('dialog button', 'Cancel').click();
    await Promise.resolve();
    expect(raw.savePersonas).not.toHaveBeenCalled();

    byText('.persona-form button', 'Delete').click();
    raw.listPersonas.mockResolvedValue([agent]);
    byText('dialog button', 'Delete agent').click();
    await vi.waitFor(() => expect(raw.savePersonas).toHaveBeenCalledWith([agent]));
    await vi.waitFor(() => expect(labelled<HTMLTextAreaElement>('Instructions').value).toBe('Help.'));
  });

  it('does not store the default sandbox rules when the rest of the form is refused', async () => {
    const { raw } = await open('agent');
    type(labelled<HTMLTextAreaElement>('never open'), '~/.ssh');
    type(labelled<HTMLTextAreaElement>('Instructions'), '  ');
    save();
    expect(raw.saveSandboxDefaultPolicy).not.toHaveBeenCalled();
    type(labelled<HTMLTextAreaElement>('Instructions'), 'Help.');
    save();
    await vi.waitFor(() => expect(raw.savePersonas).toHaveBeenCalled());
    expect(raw.saveSandboxDefaultPolicy).toHaveBeenCalledWith({ ...DEFAULT_SANDBOX_POLICY, extraDeniedPaths: ['~/.ssh'] });
  });
});

describe('shortcuts', () => {
  const row = (name: string) => $(`[data-hotkey="${name}"]`);
  const record = (name: string) => {
    const binding = row(name).querySelector<HTMLButtonElement>('.hotkey-binding')!;
    binding.focus();
    binding.click();
  };

  it('stop recording as soon as the focus goes elsewhere', async () => {
    const { raw, controller } = fixture('hotkeys');
    await controller.refresh();
    record('switchProfile');
    $('.settings-tab-btn[data-tab="personas"]').focus();
    press('h');
    window.dispatchEvent(new Event('blur'));
    expect(raw.setHotkey).not.toHaveBeenCalled();
    expect($('.hotkey-binding.recording')).toBeNull();
  });

  it('show a refused shortcut beside its row and let the window close', async () => {
    const { raw, tracked, controller } = fixture('hotkeys');
    await controller.refresh();
    raw.setHotkey.mockResolvedValue({ error: 'Another app is using that shortcut.' });
    record('toggleWindow');
    press('k', { ctrlKey: true, altKey: true });
    await vi.waitFor(() => expect(row('toggleWindow').textContent).toContain('Another app is using that shortcut.'));
    await expect(tracked.flush()).resolves.toBeUndefined();

    record('openSubmit');
    press('Escape', { shiftKey: false, ctrlKey: true });
    await vi.waitFor(() => expect(raw.setHotkey).toHaveBeenLastCalledWith('openSubmit', 'Control+Escape'));
  });

  it('refuse one that another action uses', async () => {
    const { raw, controller } = fixture('hotkeys');
    await controller.refresh();
    record('openSubmit');
    press('Tab', { shiftKey: true });
    await vi.waitFor(() => expect(row('openSubmit').textContent).toContain('"Search" already uses that shortcut'));
    expect(raw.setHotkey).not.toHaveBeenCalled();
  });

  it('say when the global one could not be registered', async () => {
    const { controller } = fixture('hotkeys', { getToggleShortcutStatus: vi.fn().mockResolvedValue({ registered: false }) });
    await controller.refresh();
    expect(row('toggleWindow').textContent).toContain('does not work');
  });
});

describe('remote web access', () => {
  const network = (label: string) => byText('.web-remote-interface-option', label).querySelector('input')!;

  it('shows the stored certificate and offers no QR code that a phone could not use', async () => {
    const { controller } = fixture('remote');
    await controller.refresh();
    expect($<HTMLInputElement>('#web-remote-tls-cert').value).toBe('/certs/cert.pem');
    expect($('#web-remote-tls-status').textContent).toContain('expired on');
    expect($('#web-remote-qr').classList.contains('hidden')).toBe(true);
    expect($('#web-remote-status').textContent).toContain('on this computer');
  });

  it('lists a network by its IPv6 address only when it has no other', async () => {
    const other = { address: 'fd00::1', family: 'IPv6' as const, internal: false, scope: 'private' as const };
    const { controller } = fixture('remote', {
      getWebRemoteState: vi.fn().mockResolvedValue({
        ...webState,
        interfaces: [...webState.interfaces, { ...other, name: 'en0', label: 'en0 again' }, { ...other, name: 'en7', label: 'en7' }],
      }),
    });
    await controller.refresh();
    expect(network('en7')).toBeTruthy();
    expect($('#web-remote-interface-list').textContent).not.toContain('en0 again');
  });

  it('shows a refused value beside its field, and Cancel brings back what is stored', async () => {
    const { controller, raw } = fixture('remote', {
      setWebRemoteConfig: vi.fn().mockResolvedValue({ error: 'Choose a port between 1024 and 65535.', field: 'port' }),
    });
    await controller.refresh();
    type($('#web-remote-port-input') as HTMLInputElement, '80');
    network('en0').click();
    $('#web-remote-save-btn').click();
    await vi.waitFor(() => expect($('[data-error-for="port"]').textContent).toContain('between 1024'));
    expect(raw.setWebRemoteConfig).toHaveBeenCalledWith(expect.objectContaining({
      port: 80, selections: [loopback, { kind: 'interface', interfaceName: 'en0', family: 'IPv4' }], tlsCertPath: '/certs/cert.pem',
    }));

    $('#web-remote-cancel-btn').click();
    expect($<HTMLInputElement>('#web-remote-port-input').value).toBe('37373');
    expect(network('en0').checked).toBe(false);
    expect($('[data-error-for="port"]').textContent).toBe('');
    expect(() => controller.assertClean()).not.toThrow();
  });

  it('shows a new token even while the form has edits', async () => {
    const { controller } = fixture('remote');
    await controller.refresh();
    type($('#web-remote-port-input') as HTMLInputElement, '4000');
    $('#web-remote-regenerate-btn').click();
    await vi.waitFor(() => expect($<HTMLInputElement>('#web-remote-token-input').value).toBe('second-token'));
    expect($<HTMLInputElement>('#web-remote-port-input').value).toBe('4000');
  });
});

describe('profiles', () => {
  const work = { id: 'work', path: '/repos/work', name: null, displayName: 'work', tint: '#7c66dc' };
  const home = { id: 'home', path: '/repos/home', name: null, displayName: 'home', tint: null };
  const names = () => [...document.querySelectorAll<HTMLInputElement>('.profile-name-input')];

  it('keep the focus while the list is updated after a rename', async () => {
    const { raw, host, controller } = fixture('environment');
    host.profilesState = { profiles: [work, home], activeProfileId: 'work' };
    controller.renderProfilesSettings();
    names()[0].focus();
    type(names()[0], 'Office');
    expect(raw.setSetting).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(raw.updateProfile).toHaveBeenCalledWith('work', { name: 'Office' }));
    const second = names()[1];
    second.focus();
    host.profilesState = { profiles: [{ ...work, name: 'Office', displayName: 'Office' }, home], activeProfileId: 'work' };
    controller.renderProfilesSettings();
    expect(document.activeElement).toBe(second);
    byText('.profile-row button', 'No color').click();
    await vi.waitFor(() => expect(raw.updateProfile).toHaveBeenCalledWith('work', { tint: null }));
  });

  it('are removed only after saying what is kept', async () => {
    const { raw, host, controller } = fixture('environment');
    host.profilesState = { profiles: [work], activeProfileId: 'work' };
    controller.renderProfilesSettings();
    $('[aria-label="Remove profile"]').click();
    expect($('dialog').textContent).toContain('everything in it are kept');
    expect(raw.removeProfile).not.toHaveBeenCalled();
    byText('dialog button', 'Remove profile').click();
    await vi.waitFor(() => expect(raw.removeProfile).toHaveBeenCalledWith('work'));
  });
});
