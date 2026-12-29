import type { SettingsHost } from '../app';
import type { ResolvedProfile, SettingsTarget } from '../../shared/ipc-contract';
import type { UpdateState } from '../../shared/types';
import { mountGitHubAccount } from '../github-account';
import { describeError } from '../lib/describe-error';
import { icon } from '../lib/icon';
import { generateTintColor, hueOf, isValidTint } from '../lib/tint';
import { FormDrafts } from '../save-lifecycle';
import { applyTheme, normalizeChoice, type ThemeChoice } from '../theme';
import { mountAgents } from './agents';
import { button, confirmAction, el, type SettingsContext } from './dom';
import { mountFontPicker } from './font-picker';
import { mountCliTools, mountExportDestinations, mountMcpServers } from './lists';
import { mountRemoteAccess } from './remote';
import { mountShortcuts } from './shortcuts';
import { startSettings } from './start';
import { SETTINGS_HTML } from './template';

const TAB_KEY = 'whim.settingsTab';
const STATUS_MS = 4_000;

function shortPath(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
}

export function mountSettings(host: SettingsHost) {
  host.settingsOverlay.innerHTML = SETTINGS_HTML;
  const api = host.whimAPI;
  const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

  // ── Messages and unsaved edits ──────────────────────────
  const status = byId('settings-status');
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  function showStatus(message: string, isError = false): void {
    clearTimeout(statusTimer);
    status.classList.toggle('hidden', !message);
    status.classList.toggle('error', isError);
    status.textContent = message;
    if (message && !isError) statusTimer = setTimeout(() => showStatus(''), STATUS_MS);
  }

  const drafts = new FormDrafts();
  const markEdited = (event: Event) => {
    const form = (event.target as Element).closest('.persona-form, [data-draft]');
    if (form) drafts.changed(form);
  };
  host.settingsOverlay.addEventListener('input', markEdited, true);
  host.settingsOverlay.addEventListener('change', markEdited, true);

  const ctx: SettingsContext = { api, drafts, showStatus };

  /** Run a button's action and say why it failed. */
  async function attempt(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      showStatus(describeError(error), true);
    }
  }

  /** A setting outside a form applies at once. If it can't be saved, the window's notice offers Retry and Discard. */
  const apply = (write: Promise<unknown>) => { void write.catch(() => {}); };

  byId('settings-close').addEventListener('click', host.closeSettings);

  // ── General ─────────────────────────────────────────────
  const themeButtons = [...host.settingsOverlay.querySelectorAll<HTMLButtonElement>('.theme-btn')];

  function syncThemeControl(choice: ThemeChoice): void {
    for (const option of themeButtons) {
      const active = option.dataset.theme === choice;
      option.classList.toggle('active', active);
      option.setAttribute('aria-pressed', String(active));
    }
  }

  for (const option of themeButtons) {
    option.addEventListener('click', () => {
      const choice = normalizeChoice(option.dataset.theme);
      applyTheme(choice);
      syncThemeControl(choice);
      apply(api.setSetting('theme', choice).then(() => api.notifyCanvasThemeChanged(choice)));
    });
  }

  void attempt(() => mountFontPicker(api));

  /** Connect a checkbox to its setting. Returns the loader. */
  function checkbox(
    id: string,
    setting: string,
    isOn: (stored: unknown) => boolean,
    store: (on: boolean) => string = String,
  ): () => Promise<void> {
    const input = byId<HTMLInputElement>(id);
    input.addEventListener('change', () => apply(api.setSetting(setting, store(input.checked))));
    return async () => { input.checked = isOn(await api.getSetting(setting)); };
  }

  const loadAutoHide = checkbox('auto-hide-side-pane-cb', 'auto_hide_side_pane', stored => stored !== false);
  const loadAutoDownload = checkbox('auto-download-updates-cb', 'auto_download_updates', stored => stored !== false);
  const loadAutoRemote = checkbox('auto-remote-cb', 'remoteAutoEnable', stored => stored === true);
  const loadCommentTrigger = checkbox('comment-hover-cb', 'comment_trigger',
    stored => stored === 'hover-or-caret', on => on ? 'hover-or-caret' : 'caret');

  const updateLine = byId('update-settings-line');
  const updateCheck = byId<HTMLButtonElement>('update-check-btn');

  function showUpdateLine(text: string, isError = false): void {
    updateLine.textContent = text;
    updateLine.classList.toggle('update-settings-line--error', isError);
  }

  function renderUpdateSettings(state: UpdateState): void {
    byId('update-current-version').textContent = state.currentVersion ? `whim ${state.currentVersion}` : 'whim';
    updateCheck.disabled = state.status === 'checking' || state.status === 'downloading' || state.status === 'disabled';
    const version = state.version ? ` ${state.version}` : '';
    const checked = state.lastCheckedAt
      ? ` Last checked ${new Date(state.lastCheckedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.`
      : '';
    switch (state.status) {
      case 'disabled': return showUpdateLine('Only the installed app updates itself.');
      case 'checking': return showUpdateLine('Checking for updates…');
      case 'available': return showUpdateLine(`Version${version} is available.`);
      case 'downloading': return showUpdateLine(`Downloading version${version}… ${state.progress ?? 0}%`);
      case 'downloaded': return showUpdateLine(`Version${version} is ready. Restart whim to use it.`);
      case 'error': return showUpdateLine(`whim could not check for updates${state.error ? `: ${state.error}` : '.'}`, true);
      default: return showUpdateLine(checked ? `You have the latest version.${checked}` : '');
    }
  }

  async function loadUpdateSettings(): Promise<void> {
    renderUpdateSettings(await api.getUpdateState());
  }

  updateCheck.addEventListener('click', () => {
    updateCheck.disabled = true;
    showUpdateLine('Checking for updates…');
    api.checkForUpdate();
  });
  byId('update-open-log-btn').addEventListener('click', () => void attempt(async () => {
    const result = await api.openUpdateLog();
    if ('error' in result) showStatus(`The update log could not be opened: ${result.error}`, true);
  }));
  api.onUpdateStateChanged(renderUpdateSettings);

  // ── Environment ─────────────────────────────────────────
  const workspacePath = byId<HTMLButtonElement>('workspace-path');
  const workspaceClear = byId<HTMLButtonElement>('workspace-clear-btn');

  function updateWorkspaceDisplay(path: string | null): void {
    workspacePath.textContent = path ? shortPath(path) : 'Not set';
    workspacePath.title = path ? `Open ${path}` : '';
    workspacePath.disabled = !path;
    workspaceClear.classList.toggle('hidden', !path);
  }
  updateWorkspaceDisplay(host.currentWorkspacePath);

  const openFolder = (path: string) => attempt(async () => {
    const problem = await api.openPath(path);
    if (problem) showStatus(`${path} could not be opened: ${problem}`, true);
  });

  async function loadWorkspaceSetting(): Promise<void> {
    host.updateWorkspaceDisplay(await api.getSetting('workspace_root'));
  }

  workspacePath.addEventListener('click', () => { if (host.currentWorkspacePath) void openFolder(host.currentWorkspacePath); });
  byId('workspace-btn').addEventListener('click', () => void attempt(async () => {
    const result = await api.selectWorkspace();
    if (result.selected) host.updateWorkspaceDisplay(result.path);
  }));
  workspaceClear.addEventListener('click', () => void attempt(async () => {
    const confirmed = await confirmAction('Clear the workspace?',
      'whim goes back to its setup screen, and agents running on this computer are stopped. The folder, everything in it and your profiles are kept.',
      'Clear workspace');
    if (!confirmed) return;
    await api.clearWorkspace();
    host.updateWorkspaceDisplay(null);
  }));

  const profilesList = byId('profiles-list');
  const noProfiles = el('div', { className: 'settings-hint', textContent: 'No profiles yet.' });
  const profileRows = new Map<string, { element: HTMLElement; update(profile: ResolvedProfile, active: boolean): void }>();

  /** Rows are updated in place: rebuilding them would take the focus from the name being typed. */
  function renderProfilesSettings(): void {
    const { profiles, activeProfileId } = host.profilesState ?? { profiles: [], activeProfileId: null };
    for (const [id, row] of profileRows) {
      if (profiles.some(profile => profile.id === id)) continue;
      row.element.remove();
      profileRows.delete(id);
    }
    for (const profile of profiles) {
      let row = profileRows.get(profile.id);
      if (!row) {
        row = createProfileRow(profile.id);
        profileRows.set(profile.id, row);
        profilesList.append(row.element);
      }
      row.update(profile, profile.id === activeProfileId);
    }
    if (profiles.length) noProfiles.remove();
    else profilesList.append(noProfiles);
  }

  function createProfileRow(id: string) {
    let profile: ResolvedProfile;
    let active = false;
    const swatch = button('', 'profile-swatch', () => {
      const hue = profile.tint ? hueOf(profile.tint) : null;
      apply(api.updateProfile(id, { tint: generateTintColor(hue ?? undefined) }));
    }, 'Change color');
    const clearTint = button('No color', 'profile-tint-clear', () => {
      apply(api.updateProfile(id, { tint: null }));
      swatch.focus();
    });
    const name = el('input', { type: 'text', className: 'profile-name-input', spellcheck: false, 'aria-label': 'Profile name' });
    name.addEventListener('change', () => apply(api.updateProfile(id, { name: name.value.trim() || null })));
    const path = button('', 'profile-path', () => void openFolder(profile.path));
    const badge = el('span', { className: 'profile-active-badge', textContent: 'Active' });
    const activate = button('Switch', 'workspace-btn', () => void attempt(async () => {
      const result = await api.activateProfile(id);
      if (!result.ok) showStatus(`There is no folder at ${profile.path} any more.`, true);
    }));
    const remove = button(icon('x'), 'row-action row-action--danger', () => void attempt(async () => {
      const others = (host.profilesState?.profiles.length ?? 0) > 1;
      const consequence = !active ? '' : others
        ? ' whim switches to another profile, and agents running on this computer are stopped.'
        : ' whim goes back to its setup screen, and agents running on this computer are stopped.';
      const confirmed = await confirmAction(`Remove "${profile.displayName}"?`,
        `The folder and everything in it are kept, so you can add it again later.${consequence}`, 'Remove profile');
      if (confirmed) await api.removeProfile(id);
    }), 'Remove profile');
    return {
      element: el('div', { className: 'profile-row' }, swatch, name, clearTint, path, badge, activate, remove),
      update(next: ResolvedProfile, isActive: boolean) {
        profile = next;
        active = isActive;
        const tint = isValidTint(profile.tint) ? profile.tint : null;
        swatch.style.background = tint ?? '';
        swatch.classList.toggle('no-tint', !tint);
        clearTint.classList.toggle('hidden', !tint);
        if (document.activeElement !== name) name.value = profile.name ?? '';
        name.placeholder = profile.displayName;
        path.textContent = shortPath(profile.path);
        path.title = `Open ${profile.path}`;
        this.element.classList.toggle('active', active);
        badge.classList.toggle('hidden', !active);
        activate.classList.toggle('hidden', active);
      },
    };
  }

  byId('profile-add-btn').addEventListener('click', () => void attempt(() => api.addProfile()));

  const modelSelect = byId<HTMLSelectElement>('model-select');
  let models: Array<{ id: string; name?: string }> = [];
  let chosenModel = '';
  const modelName = (id: string) => models.find(model => model.id === id)?.name || id;

  /** The models to choose from. One that is saved but no longer offered stays in the list, so saving can't lose it. */
  function modelOptions(chosen: string, defaultLabel: string): Array<{ value: string; label: string }> {
    const known = !chosen || models.some(model => model.id === chosen);
    return [
      { value: '', label: defaultLabel },
      ...models.map(model => ({ value: model.id, label: modelName(model.id) })),
      ...(known ? [] : [{ value: chosen, label: models.length ? `${chosen} (not available)` : chosen }]),
    ];
  }

  async function loadModels(): Promise<void> {
    const [list, stored] = await Promise.all([api.listModelsDetailed(), api.getSetting('model')]);
    models = list.models;
    chosenModel = stored ?? '';
    modelSelect.replaceChildren(...modelOptions(chosenModel, 'Chosen by Copilot').map(option => (
      el('option', { value: option.value, textContent: option.label }))));
    modelSelect.value = chosenModel;
    if (list.error) showStatus(`The list of models could not be loaded. ${list.error}`, true);
  }

  modelSelect.addEventListener('change', () => {
    chosenModel = modelSelect.value;
    apply(api.setSetting('model', chosenModel));
  });

  let githubAccount: ReturnType<typeof mountGitHubAccount> | null = null;
  let githubLogin: string | null | undefined;

  async function loadGitHubAccount(): Promise<void> {
    githubAccount ??= mountGitHubAccount(api, {
      status: byId('github-account-status'),
      signIn: byId('github-signin-btn'),
      useCode: byId('github-signin-code-btn'),
      cancel: byId('github-signin-cancel'),
      signOut: byId('github-signout-btn'),
      code: byId('github-signin-code'),
      codeValue: byId('github-signin-code-value'),
      copyCode: byId('github-signin-code-copy'),
    }, state => {
      const login = state.signedIn ? state.login : null;
      // Each account is offered its own models, here and in the agent editor.
      if (githubLogin !== undefined && login !== githubLogin) {
        void attempt(loadModels);
        panels.forget('personas');
      }
      githubLogin = login;
    });
    await githubAccount.refresh();
  }

  // ── Tabs ────────────────────────────────────────────────
  const tabs = [...host.settingsOverlay.querySelectorAll<HTMLButtonElement>('.settings-tab-btn')];
  const activeTab = () => tabs.find(tab => tab.classList.contains('active'))!.dataset.tab!;

  function showTab(name: string | undefined): void {
    const target = tabs.find(tab => tab.dataset.tab === name) ?? tabs[0];
    for (const tab of tabs) {
      const active = tab === target;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      byId(tab.getAttribute('aria-controls')!).classList.toggle('active', active);
    }
    byId('settings-active-title').textContent = target.textContent!.trim();
    try { localStorage.setItem(TAB_KEY, target.dataset.tab!); } catch { /* the tab is only a convenience */ }
  }

  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => showTab(tab.dataset.tab));
    tab.addEventListener('keydown', event => {
      const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      const target = tabs[(next + tabs.length) % tabs.length];
      target.focus();
      target.click();
    });
  }
  showTab(localStorage.getItem(TAB_KEY) ?? undefined);

  const shortcuts = mountShortcuts(ctx, { current: () => host.currentHotkeys, reload: host.loadHotkeys });
  const remote = mountRemoteAccess(ctx, () => activeTab() === 'remote');
  const agents = mountAgents(ctx, {
    load: loadModels,
    forAgent: chosen => modelOptions(chosen, `Default (${chosenModel ? modelName(chosenModel) : 'chosen by Copilot'})`),
  });
  const panels = startSettings(
    {
      general: [host.loadThemeSetting, loadAutoHide, loadCommentTrigger, mountExportDestinations(ctx), loadAutoDownload, loadUpdateSettings],
      environment: [loadWorkspaceSetting, host.refreshProfiles, loadModels, loadGitHubAccount],
      remote: [loadAutoRemote, remote.load],
      tools: [mountMcpServers(ctx), mountCliTools(ctx)],
      personas: [agents.load],
      hotkeys: [shortcuts.load],
    },
    error => showStatus(error, true),
  );

  return {
    /** Read every setting again, and go where Settings was asked to open. Forms with edits keep them. */
    async refresh(target: SettingsTarget = {}): Promise<void> {
      const tab = target.agent ? 'personas' : target.tab;
      if (tab) tabs.find(item => item.dataset.tab === tab)?.click();
      await panels.refresh();
      if (target.agent) agents.reveal(target.agent);
    },
    /** Before the window closes: a name still being typed counts as entered. */
    commitFocused(): void {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    },
    hasEdits: () => drafts.open() !== undefined,
    /** Throws while a form has edits, after showing which one. */
    assertClean(): void {
      const form = drafts.open();
      if (!form) return;
      showTab(form.closest<HTMLElement>('.settings-tab-panel')?.dataset.tab);
      form.scrollIntoView({ block: 'nearest' });
      throw new Error('Save or cancel your edits in Settings first.');
    },
    showStatus,
    syncThemeControl,
    renderProfilesSettings,
    renderHotkeysTab: shortcuts.render,
    updateWorkspaceDisplay,
  };
}
