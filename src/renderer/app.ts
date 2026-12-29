import {
  conflictingHotkey,
  eventMatchesAccelerator,
  formatAccelerator,
  keyboardEventToAccelerator,
  modifierEventToAccelerator,
} from './lib/hotkeys';
import { describeError } from './lib/describe-error';
import { plainFailure, workerSummary } from './chat/failure-text';
import { icon } from './lib/icon';
import { isValidTint } from './lib/tint';
import { DEFAULT_HOTKEYS } from '../shared/hotkeys';
import { splitComments } from '../shared/canvas-document';
import { parseFrontmatter, serializeFrontmatter, tryParseFrontmatter } from '../shared/frontmatter';
import { DEFAULT_MARKDOWN_TITLE, deriveMarkdownTitle, ensureMarkdownH1Title } from '../shared/markdown-title';
import type {
  AgentListAllItem, AgentPersona, CanvasCommit, CanvasSaveResult, CopilotAuthState, GitSyncStatus, ProfilesState, ResolvedProfile,
} from '../shared/ipc-contract';
import type {
  CanvasAgentStateSnapshot, CanvasTarget, ExportFormat, Skill, SkillInvocationInput,
} from '../shared/types';
import { versionDate, versionNote } from '../shared/version-label';
import type { WhimAPI } from '../shared/whim-api';
import { createSchedulePicker, formatScheduleDate, formatScheduleLabel } from './scheduled-skills';
import { mountGitHubAccount } from './github-account';
import { trackSettingWrites, installSaveLifecycle } from './save-lifecycle';
import { waitForCaptureStorage } from './startup';
import { startTiming, observeRendererTasks, getPerformanceTimings } from './performance';
import { askForText, askToConfirm } from './dialogs';
import { createDocumentSession, documentId, documentTarget, owningSpaceId, type WindowDocument } from './document-session';
import { focusOn, loadFocus } from './focus-mode';
import { initFontSetting } from './font-setting';
import { createStatusLine } from './status';
import { applyTheme, getResolvedTheme, normalizeChoice } from './theme';
import { isWebRemote } from './transport-mode';
import { createVoiceCapture, drawSound } from './voice-capture';
import { shouldStartHidden, shouldHideWindow, shouldPopOutCanvas, shouldCloseWindowOnCanvasClose } from './window-chrome';
import { spaceStore, type SpaceFilter } from './state/space-store';
import { agentStore } from './state/agent-store';
import { skillStore } from './state/skill-store';
import { personaStore } from './state/persona-store';
import {
  installIpcBridge,
  loadSpacesSnapshot,
  loadAgentsSnapshot,
  loadSkillsSnapshot,
  loadPersonasSnapshot,
  loadPromptsSnapshot,
  loadHistorySnapshot,
  refreshVisibleCollections,
  refreshSpaceActivity,
  returnToFirstPages,
  restoreSpace,
  getWorkspaceGeneration,
  openCanvasArtifact,
} from './state/ipc-bridge';
import { mountLists } from './views/mount';
import { humanizeToolName } from './views/list-utils';
import { focusedRow, focusNextRow } from './views/row-navigation';
import { mountUpdateBanner } from './views/UpdateBanner';
import {
  loadCanvasFeature, mountCanvas, unmountCanvas, getCanvasContent, saveCanvas as saveCanvasEditor, finishCanvas, replaceCanvasContent,
  setCanvasTheme, updateCanvasPresence, updateCanvasAgentThreadStatuses, updateCanvasAgentInteractions, updateCanvasDecorations,
  updateCanvasAgentUsers, updateCanvasFrontmatter, toggleCanvasMode, getCanvasEditorMode, appendCanvasLink, focusCanvasEditor,
  mountCanvasWorkerPanel, unmountCanvasWorkerPanel, isCanvasChatPaneOpen, closeCanvasChatPane,
} from './canvas/lazy-mount';
import { normalizeMentionLaunchText } from './canvas/editor/mentions';
import { markdownLink } from './canvas/text-editor';
import type { MentionEvent } from './canvas/MarkdownCanvas';
import type { CanvasAgentInteraction, CanvasPresence, CanvasUser, CanvasDecoration, CanvasThreadAgentStatus } from './canvas/types';
import { loadChatFeature, mountChat, unmountChat } from './chat/lazy-mount';

const finishShellTiming = startTiming('startup.shell');
observeRendererTasks();
Object.defineProperty(window, '__whimPerformance', { value: getPerformanceTimings });

declare global { interface Window { whimAPI: WhimAPI } }
const settingWrites = trackSettingWrites(window.whimAPI, () => { void settingsController?.refresh(); });
const whimAPI = settingWrites.api;

// ── Window mode ─────────────────────────────────────────
const windowMode = new URLSearchParams(window.location.search).get('mode');
const isCanvasMode = windowMode === 'canvas';
const isSettingsMode = windowMode === 'settings';
/** The pane itself, on the desktop or in a browser, rather than a window it opened. */
const isMainWindow = !isCanvasMode && !isSettingsMode;

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const appEl = element('app');
const mainView = element('main-view');
const descInput = element<HTMLTextAreaElement>('description-input');
const form = element<HTMLFormElement>('capture-form');
const submitBtn = element<HTMLButtonElement>('submit-btn');
const inputHints = element('input-hints');
const waveformCanvas = element<HTMLCanvasElement>('waveform-canvas');
const voiceFailed = element('voice-failed');
const listEl = element('space-list');
const agentSummaryEl = element('agent-summary');
const countEl = element('space-count');
const settingsBtn = element<HTMLButtonElement>('settings-btn');
const settingsOverlay = element<HTMLDivElement>('settings-overlay');
const pinBtn = element<HTMLButtonElement>('pin-btn');
const remoteBtn = element<HTMLButtonElement>('remote-btn');

// ── Welcome view refs ───────────────────────────────────
const welcomeView = element('welcome-view');
const welcomeWorkspaceBtn = element<HTMLButtonElement>('welcome-workspace-btn');
const welcomeWorkspaceHint = element('welcome-workspace-hint');
const welcomeWorkspaceCheck = element('welcome-workspace-check');
const welcomeStepWorkspace = element('welcome-step-workspace');
const welcomeStepSignIn = element('welcome-step-signin');
const welcomeSignInCheck = element('welcome-signin-check');
const welcomeModelSelect = element<HTMLSelectElement>('welcome-model-select');
const welcomeModelHint = element('welcome-model-hint');
const WELCOME_MODEL_HINT = "Reads what you capture, and runs every agent that doesn't choose its own.";
const welcomeModelCheck = element('welcome-model-check');
const welcomeStepModel = element('welcome-step-model');
const welcomeStartBtn = element<HTMLButtonElement>('welcome-start-btn');

// ── Quick start tour refs ───────────────────────────────
const tourView = element('tour-view');
const tourStepHotkey = element('tour-step-hotkey');
const tourStepTray = element('tour-step-tray');
const tourProgress = element('tour-progress');
const tourHotkeyChip = element<HTMLButtonElement>('tour-hotkey-chip');
const tourHotkeyReset = element<HTMLButtonElement>('tour-hotkey-reset');
const tourHotkeyHint = element('tour-hotkey-hint');
const tourCheckHide = element('tour-check-hide');
const tourCheckShow = element('tour-check-show');
const tourHotkeyNext = element<HTMLButtonElement>('tour-hotkey-next');
const tourHotkeySkip = element<HTMLButtonElement>('tour-hotkey-skip');
const tourTrayText = element('tour-tray-text');
const tourTrayTitle = element('tour-step-tray-title');
const tourTrayArrow = element('tour-tray-arrow');
const tourTrayCaption = element('tour-tray-caption');
const tourTrayKeys = element('tour-tray-keys');
const tourCheckTrayHide = element('tour-check-tray-hide');
const tourCheckTrayClick = element('tour-check-tray-click');
const tourTrayHideFallback = element<HTMLButtonElement>('tour-tray-hide-fallback');
const tourTrayNext = element<HTMLButtonElement>('tour-tray-next');
const tourTraySkip = element<HTMLButtonElement>('tour-tray-skip');
const tourSkipAll = element<HTMLButtonElement>('tour-skip-all');

// ── Status ──────────────────────────────────────────────
const status = createStatusLine(element('status-bar'));

function showStatus(text: string, isError = false): void {
  // Settings has a line of its own, beside its controls.
  if (settingsController) settingsController.showStatus(text, isError);
  else status.show(text, { error: isError });
}

function hideStatus(): void {
  status.hide();
}

window.addEventListener('whim:feature-load-failed', () =>
  showStatus("Part of whim didn't load. Check your connection and try again. Your text is still here.", true));

// ── Platform detection ──────────────────────────────────
// Set platform class on body for platform-adaptive styling
const __platform = (window as any).__platform as string | undefined;
if (__platform) {
  document.body.classList.add(`platform-${__platform}`);
}

// The desktop window paints its own material (macOS vibrancy, Windows Mica) and
// the stylesheet leans on it: `body` and `#app` are transparent so it shows
// through. A browser tab has no material — the page canvas is plain white — so
// dark mode landed as pale text on white. Mark the browser so styles.css can
// paint the surface the window would have.
if (isWebRemote()) {
  document.body.classList.add('web-remote');
}

// ── Window slide animation ──────────────────────────────
let windowSide: 'left' | 'right' = 'right';
let windowVisualState: 'hidden' | 'sliding-in' | 'visible' | 'sliding-out' = 'hidden';
let slideTransitionId = 0;

// Start with content off-screen (no transition) so first show() has no flash.
// Desktop only — see window-chrome.ts for why a browser must never do this.
if (shouldStartHidden({ isCanvasMode, isSettingsMode, isWebRemote: isWebRemote() })) {
  appEl.classList.add('app-hidden-right', 'app-no-transition');
}

// The browser has no window lifecycle, so the app is visible from the start
// and `slideOut()` must not mistake it for already-hidden.
if (isWebRemote()) {
  windowVisualState = 'visible';
}

/**
 * Whether a canvas is drawn in this window or handed to a new one.
 *
 * True in the desktop main window, which pops canvases out. False in the
 * popout itself, and false in a browser — which has no second window to open
 * and drops the request to open one. See window-chrome.ts.
 */
const canvasPopsOut = shouldPopOutCanvas({ isCanvasMode, isWebRemote: isWebRemote() });

/** True where a canvas shares the window with the lists and must yield it back. */
const canvasIsInline = !canvasPopsOut && !isCanvasMode;

function slideIn(side: 'left' | 'right'): void {
  slideTransitionId++;
  const myId = slideTransitionId;
  windowSide = side;
  windowVisualState = 'sliding-in';

  // Ensure the hidden class matches the desired side (no transition yet)
  appEl.classList.remove('app-hidden-left', 'app-hidden-right');
  appEl.classList.add(side === 'left' ? 'app-hidden-left' : 'app-hidden-right');
  appEl.classList.add('app-no-transition');
  void appEl.offsetHeight; // force reflow

  // Enable transitions, then remove hidden → content slides in
  appEl.classList.remove('app-no-transition');
  void appEl.offsetHeight; // force reflow
  appEl.classList.remove('app-hidden-left', 'app-hidden-right');

  const onEnd = (e: TransitionEvent): void => {
    if (e.target !== appEl || e.propertyName !== 'transform') return;
    if (slideTransitionId !== myId) return;
    appEl.removeEventListener('transitionend', onEnd);
    windowVisualState = 'visible';
  };
  appEl.addEventListener('transitionend', onEnd);

  // Fallback: mark visible after duration even if transitionend doesn't fire
  setTimeout(() => {
    if (slideTransitionId === myId && windowVisualState === 'sliding-in') {
      windowVisualState = 'visible';
    }
  }, 150);
}

function slideOut(callback?: () => void): void {
  // Nothing to slide out of in a browser: the page is the window, and hiding
  // the interface would strand the user at a blank tab with no hotkey to
  // bring it back. Callers still get their callback — dismissing a sub-view
  // and then "hiding" is a no-op here, not a failure.
  if (!shouldHideWindow({ isWebRemote: isWebRemote() })) {
    callback?.();
    return;
  }

  voice.stop();
  if (isHelpOpen()) closeHelp();

  if (windowVisualState === 'hidden') {
    whimAPI.hideWindow();
    callback?.();
    return;
  }

  slideTransitionId++;
  const myId = slideTransitionId;
  windowVisualState = 'sliding-out';
  void refreshVisibleCollections();

  // Add hidden class → transition fires, content slides out
  appEl.classList.add(windowSide === 'left' ? 'app-hidden-left' : 'app-hidden-right');

  const finish = (): void => {
    if (slideTransitionId !== myId) return;
    windowVisualState = 'hidden';
    whimAPI.hideWindow();
    callback?.();
  };

  const onEnd = (e: TransitionEvent): void => {
    if (e.target !== appEl || e.propertyName !== 'transform') return;
    if (slideTransitionId !== myId) return;
    appEl.removeEventListener('transitionend', onEnd);
    clearTimeout(fallback);
    finish();
  };
  appEl.addEventListener('transitionend', onEnd);

  // Fallback timer in case transitionend doesn't fire
  const fallback = setTimeout(() => {
    appEl.removeEventListener('transitionend', onEnd);
    finish();
  }, 150);
}

// ── Workers badge ───────────────────────────────────────
const workersBadge = element('workers-badge');
const workersStatus = element('workers-status');

/** Say on the tab, and to screen readers, how many workers can't go on alone. */
function updateWorkersBadge(): void {
  const waiting = agentStore.getState().prompts.size;
  const needsYou = waiting === 0 ? '' : waiting === 1 ? '1 needs you' : `${waiting} need you`;
  const label = needsYou ? `Workers: ${needsYou}` : 'Workers';
  workersBadge.classList.toggle('hidden', waiting === 0);
  const tab = workersBadge.closest<HTMLElement>('.filter-btn')!;
  tab.title = label;
  tab.setAttribute('aria-label', label);
  if (workersStatus.textContent !== needsYou) workersStatus.textContent = needsYou && label;
}

// ── Git sync bar ────────────────────────────────────────
const gitSyncBar = element('git-sync-bar');
const gitSyncContent = element('git-sync-content');
const gitSyncBranch = element('git-sync-branch');
const gitSyncStatusEl = element('git-sync-status');
const gitSyncPullBtn = element<HTMLButtonElement>('git-sync-pull');
const gitSyncPushBtn = element<HTMLButtonElement>('git-sync-push');
const gitSyncBehindCount = element('git-sync-behind-count');
const gitSyncAheadCount = element('git-sync-ahead-count');
const updateBannerRoot = element('update-banner-root');
let lastGitSync: GitSyncStatus | null = null;
let updateBannerVisible = false;

/**
 * Null until the first answer, and while no workspace is open. A workspace that
 * nobody set up for syncing has nothing to say.
 */
function updateGitSyncBar(sync: GitSyncStatus | null): void {
  const available = !!sync?.available;
  gitSyncBranch.replaceChildren(...available && sync.branch ? [icon('git-branch'), textElement('span', '', sync.branch)] : []);
  const inSync = available && sync.ahead === 0 && sync.behind === 0;
  gitSyncStatusEl.replaceChildren(...!sync ? []
    : sync.problem ? [icon('triangle-alert'), sync.problem]
    : sync.unavailableReason === 'detached-head' ? ['Not synced: no Git branch is checked out']
    : inSync ? [icon('check'), 'Synced'] : []);
  const hasNews = available || gitSyncStatusEl.textContent !== '';
  gitSyncContent.classList.toggle('hidden', !hasNews);
  gitSyncBar.classList.toggle('hidden', !hasNews && !updateBannerVisible);
  gitSyncBehindCount.textContent = String(sync?.behind ?? 0);
  gitSyncAheadCount.textContent = String(sync?.ahead ?? 0);
  gitSyncPullBtn.classList.toggle('hidden', !available || sync.behind === 0);
  gitSyncPushBtn.classList.toggle('hidden', !available || sync.ahead === 0);

  // Draw the eye when the counts change, but not when they first appear.
  if (available && lastGitSync?.available && (sync.ahead !== lastGitSync.ahead || sync.behind !== lastGitSync.behind)) {
    gitSyncBar.classList.remove('blink');
    void gitSyncBar.offsetWidth; // force reflow to restart the animation
    gitSyncBar.classList.add('blink');
    gitSyncBar.addEventListener('animationend', () => gitSyncBar.classList.remove('blink'), { once: true });
  }
  lastGitSync = sync;
}

mountUpdateBanner(updateBannerRoot, {
  onVisibilityChange: (visible) => {
    updateBannerVisible = visible;
    updateBannerRoot.classList.toggle('hidden', !visible);
    updateGitSyncBar(lastGitSync);
  },
});

async function refreshGitSync(): Promise<void> {
  const generation = getWorkspaceGeneration();
  const sync = await whimAPI.gitSyncStatus().catch(() => null);
  if (generation === getWorkspaceGeneration()) updateGitSyncBar(sync);
}

async function syncWithRemote(button: HTMLButtonElement, task: () => Promise<void>): Promise<void> {
  if (button.classList.contains('loading')) return;
  button.classList.add('loading');
  button.setAttribute('aria-busy', 'true');
  try {
    await task();
  } catch (error) {
    showStatus(describeError(error, { fallback: "whim couldn't sync. Check your connection and try again." }), true);
  } finally {
    button.classList.remove('loading');
    button.removeAttribute('aria-busy');
    void refreshGitSync();
  }
}

gitSyncPushBtn.addEventListener('click', () => void syncWithRemote(gitSyncPushBtn, async () => {
  const result = await whimAPI.gitPush();
  if ('error' in result) throw new Error(result.error);
  showStatus('Pushed.');
}));

gitSyncPullBtn.addEventListener('click', () => void syncWithRemote(gitSyncPullBtn, async () => {
  const result = await whimAPI.gitPull();
  if (!('error' in result)) {
    showStatus('Pulled.');
    void refreshSpaceActivity(whimAPI);
    return;
  }
  if (!result.conflict) throw new Error(result.error);
  const worker = await whimAPI.quickLaunchAgent(
    'The git workspace has diverging branches that cannot be fast-forwarded. ' +
    'Please resolve the git merge conflict. Run `git pull --no-ff origin` to pull and merge, ' +
    'then resolve any conflicts in the working directory and commit the result.',
  );
  if ('error' in worker) {
    throw new Error("Both sides changed, and whim couldn't start a worker to merge them. Merge them with Git, then try again.");
  }
  status.show('Both sides changed. A worker is merging them.', {
    actions: [{ label: 'Open', run: () => void openAgentChat(worker.agentId) }],
  });
}));

whimAPI.onGitSyncChanged(updateGitSyncBar);

document.addEventListener('visibilitychange', () => {
  void refreshVisibleCollections();
  if (!document.hidden) void refreshGitSync();
});

// ── Tabs ────────────────────────────────────────────────
const filterBar = element('filter-bar');
const tabs = [...filterBar.querySelectorAll<HTMLButtonElement>('.filter-btn')];

const currentTab = (): SpaceFilter => spaceStore.getState().filter;

/** Read what the open tab lists. */
function loadTab(): Promise<void> {
  switch (currentTab()) {
    case 'agents': return loadAgentsSnapshot(whimAPI, { invalidate: true });
    case 'skills': return loadSkillsSnapshot(whimAPI, { invalidate: true });
    case 'closed': return loadHistorySnapshot(whimAPI, { invalidate: true });
    case 'open': return loadSpacesSnapshot(whimAPI, { invalidate: true });
  }
}

function setFilter(filter: SpaceFilter): void {
  if (filter === currentTab()) return;
  if (spaceStore.getState().searchMode) exitSearchMode();
  spaceStore.setFilter(filter);
  returnToFirstPages();
  for (const tab of tabs) {
    const active = tab.dataset.filter === filter;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  form.classList.toggle('hidden', filter === 'closed');
  agentSummaryEl.classList.toggle('hidden', filter !== 'agents');
  listEl.scrollTop = 0;
  hideMentionDropdown();
  refreshCaptureBox();
  void loadTab();
}

function focusActiveFilter(): void {
  tabs.find(tab => tab.dataset.filter === currentTab())?.focus();
}

filterBar.addEventListener('click', (e) => {
  const tab = (e.target as HTMLElement).closest<HTMLElement>('.filter-btn');
  if (tab) setFilter(tab.dataset.filter as SpaceFilter);
});

filterBar.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const index = tabs.findIndex(tab => tab.dataset.filter === currentTab());
    const next = tabs[(index + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    setFilter(next.dataset.filter as SpaceFilter);
    next.focus();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    e.stopPropagation();
    if (currentTab() === 'closed') focusNextRow(listEl, 1);
    else descInput.focus();
  }
});

// ── Settings ────────────────────────────────────────────
// Settings is a window of its own; these controls exist only there.
let settingsController: ReturnType<typeof import('./settings/controls').mountSettings> | undefined;
let settingsLoading: Promise<NonNullable<typeof settingsController>> | undefined;

function loadSettingsControls(): Promise<NonNullable<typeof settingsController>> {
  settingsLoading ??= import('./settings/controls').then(({ mountSettings }) => {
    settingsController = mountSettings(settingsHost());
    return settingsController;
  });
  return settingsLoading;
}

settingsBtn.addEventListener('click', () => whimAPI.openSettingsWindow());

function closeSettings(): void {
  void flushLocalDrafts().then(() => window.close(), error => showStatus(
    describeError(error, { fallback: "whim couldn't save your settings. Try again before you close." }), true));
}

// ── Pin toggle ──────────────────────────────────────────
function showPinned(pinned: boolean): void {
  pinBtn.classList.toggle('active', pinned);
  pinBtn.title = pinned ? 'Let the pane hide again' : 'Keep the pane open';
  pinBtn.setAttribute('aria-pressed', String(pinned));
}

pinBtn.addEventListener('click', () => {
  const pinned = !pinBtn.classList.contains('active');
  whimAPI.setPinned(pinned);
  showPinned(pinned);
});

whimAPI.onPinnedChanged(showPinned);

// ── Remote control + QR overlay ─────────────────────────
let appRemoteUrl: string | null = null;
let appRemoteAgentId: string | null = null;
let appRemoteLoading = false;
let appRemoteResetting = false;
let appRemoteHint: string | null = null;
let appRemoteHintTimer: ReturnType<typeof setTimeout> | null = null;
let appRemoteOverlayEl: HTMLDivElement | null = null;

function hideAppRemoteOverlay(): void {
  if (!appRemoteOverlayEl) return;
  const hadFocus = appRemoteOverlayEl.contains(document.activeElement);
  appRemoteOverlayEl.remove();
  appRemoteOverlayEl = null;
  if (hadFocus) remoteBtn.focus();
}

function refreshAppRemoteOverlay(): void {
  if (appRemoteOverlayEl) showAppRemoteOverlay();
}

/** Show the overlay, or draw it again with what is known now. */
function showAppRemoteOverlay(): void {
  const focused = appRemoteOverlayEl?.contains(document.activeElement) ?? true;
  appRemoteOverlayEl?.remove();

  const overlay = document.createElement('div');
  overlay.className = 'remote-overlay app-remote-overlay';
  overlay.style.position = 'fixed';
  overlay.style.inset = '0';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', 'Remote control');

  const backdrop = document.createElement('div');
  backdrop.className = 'remote-overlay-backdrop';
  backdrop.addEventListener('click', hideAppRemoteOverlay);
  overlay.appendChild(backdrop);

  const panel = document.createElement('div');
  panel.className = 'remote-overlay-panel';

  const header = document.createElement('div');
  header.className = 'remote-overlay-header';
  const title = document.createElement('span');
  title.className = 'remote-overlay-title';
  title.textContent = 'Remote control';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'row-action';
  closeBtn.append(icon('x'));
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.addEventListener('click', hideAppRemoteOverlay);
  header.append(title, closeBtn);
  panel.appendChild(header);

  const body = document.createElement('div');
  body.className = 'remote-overlay-body';
  const describe = (text: string): void => {
    const desc = document.createElement('p');
    desc.className = 'remote-overlay-desc';
    desc.textContent = text;
    body.appendChild(desc);
  };

  if (appRemoteUrl) {
    const url = appRemoteUrl;
    describe('Scan the QR code or open the link to steer your workers from another device. It covers every space in this workspace.');

    const qrWrap = document.createElement('div');
    qrWrap.className = 'remote-overlay-qr';
    const img = document.createElement('img');
    img.alt = 'QR code for the remote control link';
    qrWrap.appendChild(img);
    body.appendChild(qrWrap);
    void import('qrcode')
      .then(({ default: QRCode }) => QRCode.toDataURL(url, { width: 200, margin: 2 }))
      .then(dataUrl => { img.src = dataUrl; })
      .catch(() => qrWrap.remove());

    const link = document.createElement('a');
    link.className = 'remote-overlay-link';
    link.href = '#';
    link.textContent = url;
    link.addEventListener('click', (e) => { e.preventDefault(); void whimAPI.openExternal(url); });
    body.appendChild(link);

    const copyBtn = document.createElement('button');
    copyBtn.className = 'remote-overlay-copy';
    copyBtn.textContent = 'Copy link';
    copyBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(url)
        .then(() => showAppRemoteHint('Link copied.'), () => showAppRemoteHint("whim couldn't copy the link. Select it and copy it yourself."));
    });
    body.appendChild(copyBtn);
  } else if (appRemoteLoading) {
    describe('Starting a worker and turning on remote control…');
  } else {
    describe("There's no link yet. Make sure this workspace is a GitHub repository, then try again.");
    const retryBtn = document.createElement('button');
    retryBtn.className = 'remote-overlay-copy';
    retryBtn.textContent = 'Try again';
    retryBtn.addEventListener('click', () => { void bootstrapAppRemote(); });
    body.appendChild(retryBtn);
  }

  if (appRemoteHint) {
    const hint = document.createElement('div');
    hint.className = 'remote-overlay-hint';
    hint.setAttribute('role', 'status');
    hint.textContent = appRemoteHint;
    body.appendChild(hint);
  }

  if (appRemoteUrl || appRemoteResetting) {
    const resetBtn = document.createElement('button');
    resetBtn.className = 'remote-overlay-reset';
    resetBtn.title = 'Turn remote control off and on again, in case the link stopped working';
    resetBtn.disabled = appRemoteResetting || appRemoteLoading;
    resetBtn.textContent = appRemoteResetting ? 'Resetting…' : 'Reset link';
    resetBtn.addEventListener('click', () => { void resetAppRemote(); });
    body.appendChild(resetBtn);
  }

  const disableBtn = document.createElement('button');
  disableBtn.className = 'remote-overlay-disable';
  disableBtn.textContent = 'Turn off remote control';
  disableBtn.addEventListener('click', () => {
    whimAPI.setAppRemote(false).then(hideAppRemoteOverlay,
      () => showAppRemoteHint("whim couldn't turn off remote control. Try again."));
  });
  body.appendChild(disableBtn);

  panel.appendChild(body);
  overlay.appendChild(panel);
  document.body.appendChild(overlay);
  appRemoteOverlayEl = overlay;
  if (focused) closeBtn.focus();
}

/**
 * Bootstrap remote control: launch a workspace agent (if needed) and enable
 * remote on it.  Idempotent — safe to call when remote is already enabled.
 */
async function bootstrapAppRemote(): Promise<void> {
  if (appRemoteLoading) return;
  appRemoteLoading = true;
  refreshAppRemoteOverlay();
  try {
    const result = await whimAPI.setAppRemote(true);
    if ('error' in result) throw new Error(result.error);
    const urlAgent = result.agents.find(a => a.url);
    if (urlAgent?.url) {
      appRemoteUrl = urlAgent.url;
      appRemoteAgentId = urlAgent.agentId;
    }
    // If still no URL, the onAppRemoteChanged or onAgentRemoteChanged
    // events will update appRemoteUrl and we refresh the overlay then.
  } catch (error) {
    console.error('[remote] could not turn on remote control', error);
    showAppRemoteHint(describeError(error, { fallback: "whim couldn't turn on remote control. Check your connection and try again." }));
  } finally {
    appRemoteLoading = false;
    refreshAppRemoteOverlay();
  }
}

function showAppRemoteHint(msg: string): void {
  if (appRemoteHintTimer) clearTimeout(appRemoteHintTimer);
  appRemoteHint = msg;
  refreshAppRemoteOverlay();
  appRemoteHintTimer = setTimeout(() => {
    appRemoteHint = null;
    refreshAppRemoteOverlay();
  }, 6000);
}

/**
 * Force-reset the app-level remote link.  Targets the supervisor agent
 * (appRemoteAgentId) for an atomic main-process disable+enable.  Falls back
 * to bootstrapAppRemote() if no supervisor is known (e.g. nothing was ever
 * launched, or the supervisor died and was cleared).
 */
async function resetAppRemote(): Promise<void> {
  if (appRemoteResetting || appRemoteLoading) return;
  const agentId = appRemoteAgentId;
  if (!agentId) {
    await bootstrapAppRemote();
    return;
  }

  appRemoteResetting = true;
  refreshAppRemoteOverlay();
  try {
    const result = await whimAPI.resetAgentRemote(agentId);
    if ('error' in result) throw new Error(result.error);
    if (result.url) {
      // The push event will also update appRemoteUrl, but set it now so the
      // overlay refreshes immediately.
      appRemoteUrl = result.url;
      appRemoteAgentId = agentId;
      showAppRemoteHint(result.changed ? 'You have a new link.' : 'The link is still the same.');
    } else {
      showAppRemoteHint('Remote control was reset, but there is no link yet.');
    }
  } catch (error) {
    console.error('[remote] reset failed', error);
    showAppRemoteHint(describeError(error, { fallback: "whim couldn't reset the link. Try again." }));
  } finally {
    appRemoteResetting = false;
    refreshAppRemoteOverlay();
  }
}

remoteBtn.addEventListener('click', () => {
  // Always show the overlay immediately so the user gets feedback.
  showAppRemoteOverlay();
  // If we don't have a URL yet, bootstrap (launches a workspace supervisor
  // if needed and enables remote on it).  The backend coalesces concurrent
  // calls so multiple rapid clicks are safe.
  if (!appRemoteUrl) void bootstrapAppRemote();
});

function showAppRemote({ enabled, agents }: { enabled: boolean; agents: Array<{ agentId: string; url?: string }> }): void {
  const urlAgent = enabled ? agents.find(a => a.url) : undefined;
  // Without a link, forget the old one so the next click starts a fresh worker.
  appRemoteUrl = urlAgent?.url ?? null;
  appRemoteAgentId = urlAgent?.agentId ?? null;
  remoteBtn.classList.toggle('active', enabled);
  remoteBtn.setAttribute('aria-pressed', String(enabled));
  remoteBtn.title = enabled ? 'Remote control is on. Show the link' : 'Turn on remote control';
  if (enabled) refreshAppRemoteOverlay();
  else hideAppRemoteOverlay();
}

whimAPI.onAppRemoteChanged(showAppRemote);

/** Forget the link once the worker behind it can't be reached any more. */
function forgetAppRemote(agentId: string): void {
  if (appRemoteAgentId !== agentId) return;
  appRemoteUrl = null;
  appRemoteAgentId = null;
  refreshAppRemoteOverlay();
}

// ── Theme ───────────────────────────────────────────────
void initFontSetting(whimAPI)
  .catch(error => showStatus(describeError(error, { fallback: "whim couldn't load your font. It's using the standard one." }), true));

// Theme resolve/apply/persist + OS-change handling lives in ./theme.
// app.ts only loads the stored choice and wires the Settings control.
async function loadThemeSetting(): Promise<void> {
  const stored = normalizeChoice(await whimAPI.getSetting('theme'));
  applyTheme(stored);
  settingsController?.syncThemeControl(stored);
}

// ── Agents ──────────────────────────────────────────────
let personas: AgentPersona[] = [];
const DEFAULT_AGENT_HANDLE = 'agent';
const DEFAULT_AGENT_INSTRUCTIONS = 'Follow the users instructions and respond to comments or create comments when you work on canvas.md documents.';

function ensureDefaultAgent(): void {
  const hasDefault = personas.some(p => p.handle === DEFAULT_AGENT_HANDLE);
  if (!hasDefault) {
    personas.unshift({
      id: 'default-agent',
      handle: DEFAULT_AGENT_HANDLE,
      instructions: DEFAULT_AGENT_INSTRUCTIONS,
      model: '',
      runLocation: 'local',
    });
    // Persist immediately so backend knows about it
    whimAPI.savePersonas(personas);
  }
}

// ── Capture box ─────────────────────────────────────────
const PLACEHOLDERS: Record<SpaceFilter, string> = {
  open: 'What needs to get done?',
  closed: '',
  skills: 'Describe a skill to create…',
  agents: 'What should a worker do? Start with @ to pick an agent',
};
const SEARCH_PLACEHOLDERS: Record<SpaceFilter, string> = {
  open: 'Search spaces…',
  closed: '',
  skills: 'Search skills…',
  agents: 'Search workers…',
};

/** Bring the box in line with what is in it and what it is for. */
function refreshCaptureBox(): void {
  const { filter, searchMode } = spaceStore.getState();
  const hint = searchMode ? SEARCH_PLACEHOLDERS[filter] : PLACEHOLDERS[filter];
  descInput.placeholder = hint;
  descInput.setAttribute('aria-label', hint);
  descInput.classList.toggle('search-mode', searchMode);
  inputHints.classList.toggle('hidden', searchMode || descInput.value !== '' || voice.state() === 'recording');

  descInput.style.height = 'auto';
  const maxHeight = 120; // ~5 lines
  descInput.style.height = `${Math.min(descInput.scrollHeight, maxHeight)}px`;
  descInput.style.overflowY = descInput.scrollHeight > maxHeight ? 'auto' : 'hidden';
}

/** Put text in the box with the caret after it. */
function setCaptureText(text: string): void {
  descInput.value = text;
  descInput.setSelectionRange(text.length, text.length);
  refreshCaptureBox();
}

/** Empty the box after its text was used, unless the user has typed on. */
function clearCaptureText(submitted: string): void {
  if (descInput.value !== submitted) return;
  setCaptureText('');
  hideMentionDropdown();
}

descInput.addEventListener('input', refreshCaptureBox);

// ── Voice ───────────────────────────────────────────────
let stopDrawing: (() => void) | undefined;

const voice = createVoiceCapture({
  transcribe: samples => whimAPI.transcribe(samples),
  changed(state, stream) {
    stopDrawing?.();
    stopDrawing = undefined;
    const recording = state === 'recording';
    const { width, height } = descInput.getBoundingClientRect();
    descInput.classList.toggle('hidden', recording);
    waveformCanvas.classList.toggle('hidden', !recording);
    if (recording) stopDrawing = drawSound(waveformCanvas, stream!, width, height);
    voiceFailed.classList.toggle('hidden', state !== 'failed');

    submitBtn.replaceChildren(icon(recording ? 'square' : 'corner-down-left'));
    submitBtn.title = recording ? 'Stop recording' : 'Save (Enter)';
    submitBtn.setAttribute('aria-label', recording ? 'Stop recording' : 'Save');
    refreshCaptureBox();
    // The control that had focus may just have been hidden.
    if (document.activeElement === document.body || document.activeElement === submitBtn) {
      (recording ? submitBtn : descInput).focus();
    }

    if (recording) status.show('Listening… Press Space to stop.', { lasting: true });
    else if (state === 'transcribing') status.show('Turning your words into text…', { lasting: true });
    else hideStatus();
  },
  heard(text) {
    const before = descInput.value.trimEnd();
    setCaptureText(before ? `${before} ${text}` : text);
    descInput.focus();
    // Search and @mentions follow what is typed; speaking counts too.
    descInput.dispatchEvent(new Event('input', { bubbles: true }));
    if (!spaceStore.getState().searchMode) showStatus('Press Enter to save.');
  },
  nothing: message => showStatus(message, true),
});

element('voice-retry').addEventListener('click', () => void voice.retry());
element('voice-discard').addEventListener('click', () => {
  voice.discard();
  descInput.focus();
});
submitBtn.addEventListener('click', (e) => {
  if (voice.state() !== 'recording') return;
  e.preventDefault();
  voice.stop();
});

// ── Prompt @-mention autocomplete ───────────────────────
// When the prompt starts with @<token>, show a dropdown of matching agents and
// skills. Agent mentions launch workers; skill mentions create runnable
// canvases.
type PromptMention =
  | { kind: 'agent'; handle: string; label: string; emoji?: string; description?: string }
  | { kind: 'skill'; handle: string; label: string; emoji?: string; description?: string };

const mentionDropdown = element('persona-mention-dropdown');
let mentionMatches: PromptMention[] = [];
let mentionSelectedIndex = 0;
/** What the user picked from the list, in case an agent and a skill share a handle. */
let pickedMention: PromptMention | null = null;
let mentionComposing = false;

descInput.addEventListener('compositionstart', () => { mentionComposing = true; });
descInput.addEventListener('compositionend', () => {
  mentionComposing = false;
  refreshMentionDropdown();
});

/** Split a leading "@token" from the text after it. */
function splitMention(value: string): { token: string; rest: string } | null {
  const match = /^@(\S*)([\s\S]*)$/.exec(value);
  return match && { token: match[1], rest: match[2] };
}

function normalizeMentionText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

function mentionCandidates(): PromptMention[] {
  return [
    ...personas.map(({ handle, emoji, instructions }) =>
      ({ kind: 'agent' as const, handle, label: `@${handle}`, emoji: emoji || '🤖', description: instructions })),
    ...skillStore.getState().skills.map(({ id, name, emoji, description }) =>
      ({ kind: 'skill' as const, handle: id, label: name, emoji: emoji || '🧩', description })),
  ];
}

/** The agent or skill a token names in full. Agents win a tie the user didn't settle. */
function resolveMention(token: string): PromptMention | null {
  if (pickedMention?.handle === token) return pickedMention;
  const wanted = normalizeMentionText(token);
  if (!wanted) return null;
  return mentionCandidates().find(({ kind, handle, label }) =>
    handle.toLowerCase() === token.toLowerCase() || (kind === 'skill' && normalizeMentionText(label) === wanted)) ?? null;
}

function refreshMentionDropdown(): void {
  if (mentionComposing) return;
  const mention = spaceStore.getState().searchMode ? null : splitMention(descInput.value);
  if (mention?.token !== pickedMention?.handle) pickedMention = null;
  // Once there is text after the token, the user has moved on from choosing.
  if (!mention || mention.rest) {
    hideMentionDropdown();
    return;
  }

  // Agents saved in the settings window become available without a restart.
  void refreshMentionSources();

  const lower = mention.token.toLowerCase();
  const normalized = normalizeMentionText(mention.token);
  mentionMatches = mentionCandidates().filter(({ kind, handle, label, description }) => kind === 'agent'
    ? handle.toLowerCase().startsWith(lower)
    : !lower || handle.toLowerCase().startsWith(normalized) || normalizeMentionText(label).startsWith(normalized)
      || label.toLowerCase().includes(lower) || description?.toLowerCase().includes(lower)).slice(0, 10);
  if (mentionMatches.length === 0) {
    hideMentionDropdown();
    return;
  }
  if (mentionSelectedIndex >= mentionMatches.length) mentionSelectedIndex = 0;
  renderMentionDropdown();
}

let mentionSourcesReadAt = 0;
/** Throttled, because it is asked for on every keystroke. */
async function refreshMentionSources(): Promise<void> {
  const now = Date.now();
  if (now - mentionSourcesReadAt < 1500) return;
  mentionSourcesReadAt = now;
  const before = JSON.stringify(mentionCandidates());
  await Promise.all([loadPersonasSnapshot(whimAPI), loadSkillsSnapshot(whimAPI)]);
  if (JSON.stringify(mentionCandidates()) !== before && document.activeElement === descInput) refreshMentionDropdown();
}

function renderMentionDropdown(): void {
  mentionDropdown.replaceChildren(...mentionMatches.map((mention, index) => {
    const selected = index === mentionSelectedIndex;
    const item = document.createElement('button');
    item.type = 'button';
    item.id = `mention-option-${index}`;
    item.tabIndex = -1;
    item.className = `mention-item mention-item-${mention.kind}${selected ? ' selected' : ''}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(selected));

    const label = document.createElement('span');
    label.className = 'mention-item-handle';
    label.textContent = `${mention.emoji} ${mention.label}`;
    item.append(label);
    const summary = mention.description?.split('\n')[0];
    if (summary) {
      const description = document.createElement('span');
      description.className = 'mention-item-instructions';
      description.textContent = summary.length > 80 ? `${summary.slice(0, 77)}…` : summary;
      item.append(description);
    }

    item.addEventListener('mousedown', (e) => {
      // mousedown to fire before blur/input loses focus
      e.preventDefault();
      acceptMention(mention);
    });
    return item;
  }));
  mentionDropdown.classList.remove('hidden');
  descInput.setAttribute('aria-activedescendant', `mention-option-${mentionSelectedIndex}`);
}

function hideMentionDropdown(): void {
  mentionDropdown.classList.add('hidden');
  descInput.removeAttribute('aria-activedescendant');
  mentionMatches = [];
  mentionSelectedIndex = 0;
}

function acceptMention(mention: PromptMention): void {
  const { rest } = splitMention(descInput.value)!;
  setCaptureText(`@${mention.handle} ${rest.trimStart()}`);
  pickedMention = mention;
  hideMentionDropdown();
}

descInput.addEventListener('input', refreshMentionDropdown);
descInput.addEventListener('blur', hideMentionDropdown);

// ── Search ──────────────────────────────────────────────
let searchTimer: ReturnType<typeof setTimeout> | undefined;
/** What was being written when search took over the box. */
let setAsideDraft = '';

let searching: Promise<void> = Promise.resolve();

/** Search for what is in the box now, without waiting for the typing to pause. */
function runSearch(): Promise<void> {
  clearTimeout(searchTimer);
  const query = descInput.value.trim();
  if (query !== spaceStore.getState().activeSearchQuery) {
    spaceStore.setSearch(true, query);
    // The skill list is all here already and filters itself.
    searching = currentTab() === 'skills' ? Promise.resolve() : loadTab();
  }
  return searching;
}

descInput.addEventListener('input', () => {
  if (!spaceStore.getState().searchMode) return;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void runSearch(), 150);
});

function enterSearchMode(): void {
  setAsideDraft = descInput.value;
  spaceStore.setSearch(true);
  hideMentionDropdown();
  setCaptureText('');
  descInput.focus();
}

/** Leave search and put back what was being written. */
function exitSearchMode(): void {
  clearTimeout(searchTimer);
  const searched = spaceStore.getState().activeSearchQuery !== '';
  spaceStore.setSearch(false);
  setCaptureText(setAsideDraft);
  setAsideDraft = '';
  if (searched) void loadTab();
}

/** Open the first thing the search in the box finds. */
async function openFirstMatch(): Promise<void> {
  const query = descInput.value.trim();
  await runSearch();
  if (!spaceStore.getState().searchMode || descInput.value.trim() !== query) return;
  const { failed } = currentTab() === 'agents' ? agentStore.getState() : spaceStore.getState();
  if (failed) showStatus("whim couldn't search just now. Try again.", true);
  else listEl.querySelector<HTMLElement>('[data-row-open]')?.click();
}

// ── Capture box keys ────────────────────────────────────
// The mention list takes its keys before anything else in the box does.
descInput.addEventListener('keydown', (e) => {
  if (e.isComposing || mentionMatches.length === 0) return;
  const move = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? mentionMatches.length - 1 : 0;
  if (move) {
    mentionSelectedIndex = (mentionSelectedIndex + move) % mentionMatches.length;
    renderMentionDropdown();
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    acceptMention(mentionMatches[mentionSelectedIndex]);
  } else if (e.key === 'Escape') {
    hideMentionDropdown();
  } else {
    return;
  }
  e.preventDefault();
  e.stopImmediatePropagation();
});

descInput.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const { searchMode } = spaceStore.getState();
  if (matchesHotkey(e, 'toggleSearch')) {
    e.preventDefault();
    if (searchMode) exitSearchMode();
    else enterSearchMode();
    return;
  }

  // The tabs are above the box and the list is below it.
  if (matchesHotkey(e, 'navigateUp') && !descInput.value.slice(0, descInput.selectionStart).includes('\n')) {
    e.preventDefault();
    e.stopPropagation();
    focusActiveFilter();
    return;
  }
  if (matchesHotkey(e, 'navigateDown') && !descInput.value.slice(descInput.selectionEnd).includes('\n')) {
    e.preventDefault();
    e.stopPropagation();
    focusNextRow(listEl, 1);
    return;
  }

  // Enter submits by default; Shift+Enter inserts newline
  if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
    if (e.metaKey || e.ctrlKey) {
      // With nothing to save this is the shortcut for opening a row in a new window.
      if (searchMode || !descInput.value.trim()) return;
      e.stopPropagation();
    }
    e.preventDefault();
    if (!e.repeat) submit();
    return;
  }

  // Holding Space down repeats it, and only the first press means "record".
  if (e.key === ' ' && descInput.value === '') {
    e.preventDefault();
    if (!e.repeat) void voice.start();
  }
});

// ── Capture ─────────────────────────────────────────────
let captureFlight: Promise<void> | undefined;

/** Use what is in the box, one submission at a time. */
function submit(): void {
  if (captureFlight || voice.state() === 'recording') return;
  const current = spaceStore.getState().searchMode ? openFirstMatch() : submitCapture();
  captureFlight = current;
  void current
    .catch(error => showStatus(describeError(error, { fallback: "That didn't work. Your text is still here; try again." }), true))
    .finally(() => { if (captureFlight === current) captureFlight = undefined; });
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  submit();
});

/** Commands answer a refusal instead of throwing it. Make it stop what follows like any other failure. */
function unlessFailed<T>(result: T, fallback: string): Exclude<T, false | { error: string }> {
  const { error, message } = Object(result) as { error?: unknown; message?: unknown };
  if (result === false || error) throw new Error(describeError(message ?? error, { fallback }));
  return result as Exclude<T, false | { error: string }>;
}

async function submitCapture(): Promise<void> {
  const generation = getWorkspaceGeneration();
  const isCurrent = (): boolean => generation === getWorkspaceGeneration();
  const submitted = descInput.value;
  const text = submitted.trim();
  const tab = currentTab();
  if (!text && tab === 'agents') {
    await openAgentChat();
    return;
  }
  if (!text && tab === 'skills') return;

  await workspaceKnown;
  if (!currentWorkspacePath) throw new Error('Choose a workspace folder first. Your text is still here.');
  if (await waitForCaptureStorage(whimAPI, isCurrent) !== 'ready') return;

  if (!text) {
    await openBlankSpace();
    return;
  }

  const mention = splitMention(text);
  if (mention?.token) {
    if (!resolveMention(mention.token)) await Promise.all([loadPersonasSnapshot(whimAPI), loadSkillsSnapshot(whimAPI)]);
    if (!isCurrent()) return;
    const named = resolveMention(mention.token);
    const rest = mention.rest.trim();
    if (named?.kind === 'skill') {
      await runSkill({ skillId: named.handle, intent: rest, run: true, source: 'side-panel' });
      clearCaptureText(submitted);
      return;
    }
    if (named && !rest) {
      setCaptureText(`@${named.handle} `);
      showStatus(`Say what @${named.handle} should do, then press Enter.`);
      return;
    }
    if (named) {
      await startWorker(rest, named.handle, submitted, isCurrent);
      return;
    }
  }

  if (tab === 'agents') {
    await startWorker(text, undefined, submitted, isCurrent);
  } else if (tab === 'skills') {
    status.show('Creating your skill…', { lasting: true });
    unlessFailed(await whimAPI.createSkillFromPrompt(text), "whim couldn't create that skill. Your text is still here; try again.");
    if (!isCurrent()) return;
    clearCaptureText(submitted);
    showStatus('A worker is writing your skill. It shows up here when it is ready.');
  } else {
    const finishSave = startTiming('save.capture');
    const space = await whimAPI.create({ body: text }).then(result => {
      finishSave(!('error' in result));
      return result;
    }, error => { finishSave(false); throw error; });
    if (!isCurrent()) return;
    spaceStore.upsertSpace(unlessFailed(space, "whim couldn't save that. Your text is still here; try again."));
    clearCaptureText(submitted);
    hideStatus();
  }
}

async function startWorker(
  prompt: string, handle: string | undefined, submitted: string, isCurrent: () => boolean,
): Promise<void> {
  const who = handle ? `@${handle}` : 'A worker';
  status.show(handle ? `Starting @${handle}…` : 'Starting a worker…', { lasting: true });
  const worker = unlessFailed(await whimAPI.quickLaunchAgent(prompt, handle),
    "whim couldn't start a worker. Your text is still here; try again.");
  if (!isCurrent()) return;
  clearCaptureText(submitted);
  status.show(`${who} is on it.`, { actions: [{ label: 'Open', run: () => void openAgentChat(worker.agentId) }] });
  void loadAgentsSnapshot(whimAPI, { invalidate: true });
}

/** Open an empty canvas to write in. It is discarded if nothing gets written. */
async function openBlankSpace(): Promise<void> {
  const space = unlessFailed(await whimAPI.create({ body: '' }), "whim couldn't make a new space. Try again.");
  spaceStore.upsertSpace(space);
  openDocument({ kind: 'space', id: space.id, title: space.description, isNew: true });
}

// ── Workspace setting ───────────────────────────────────
let currentWorkspacePath: string | null = null;
let markWorkspaceKnown!: () => void;
/** Settled once whim has found out whether there is a workspace. */
const workspaceKnown = new Promise<void>(resolve => { markWorkspaceKnown = resolve; });

/** Folder name of the active workspace, used to label the Spaces tab. */
function workspaceTabLabel(): string {
  if (!currentWorkspacePath) return 'Spaces';
  const parts = currentWorkspacePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? 'Spaces';
}

function updateWorkspaceDisplay(path: string | null): void {
  currentWorkspacePath = path;
  settingsController?.updateWorkspaceDisplay(path);
  renderWorkspaceTab();
  markWorkspaceKnown();
}

// ── Workspace profiles ──────────────────────────────────
const brandLogo = element<HTMLButtonElement>('brand-logo');
const workspaceTabNameEl = element('workspace-tab-name');

let profilesState: ProfilesState | null = null;

/** Paint (or clear) the per-profile tint wash + accent. Safe with null/invalid values. */
function applyProfileTint(tint: string | null): void {
  const root = document.documentElement;
  if (tint && isValidTint(tint)) {
    root.style.setProperty('--profile-tint', tint);
    document.body.classList.add('has-profile-tint');
  } else {
    root.style.removeProperty('--profile-tint');
    document.body.classList.remove('has-profile-tint');
  }
}

function getActiveProfile(): ResolvedProfile | null {
  if (!profilesState) return null;
  return profilesState.profiles.find(p => p.id === profilesState!.activeProfileId) ?? null;
}

/** Apply the active profile's tint to this window. */
function applyActiveProfileTint(): void {
  applyProfileTint(getActiveProfile()?.tint ?? null);
}

/** Show the active profile's colour on a dot, if it has one. */
function paintProfileDot(dot: HTMLElement | null | undefined, tint: string | null | undefined): void {
  const visible = !!tint && isValidTint(tint);
  if (visible) dot!.style.background = tint;
  dot?.classList.toggle('hidden', !visible);
}

/**
 * Mark the "whim" logo with the active profile's tint dot. The name itself is
 * not repeated here — the leading Spaces tab already carries it, and two copies
 * of the same word crowded the bottom bar. The logo cycles profiles on click
 * when more than one exists.
 */
function renderProfileBrand(): void {
  const active = getActiveProfile();
  const canCycle = !!active && profilesState!.profiles.length > 1;
  paintProfileDot(brandLogo.querySelector<HTMLElement>('.profile-mark'), active?.tint);
  brandLogo.classList.toggle('clickable', canCycle);
  brandLogo.disabled = !canCycle;
  brandLogo.title = canCycle ? `Switch profile. You're in ${active.displayName}` : active?.displayName ?? '';
}

/**
 * Label the leading Spaces tab with the active workspace so the user is
 * oriented. Switching workspaces stays explicit (logo click / hotkey).
 */
function renderWorkspaceTab(): void {
  const active = getActiveProfile();
  const label = active?.displayName ?? workspaceTabLabel();
  workspaceTabNameEl.textContent = label;
  const tab = workspaceTabNameEl.closest<HTMLElement>('.filter-btn')!;
  tab.title = active ? `Spaces in ${label}\n${active.path}` : 'Spaces';
  tab.setAttribute('aria-label', label === 'Spaces' ? 'Spaces' : `Spaces in ${label}`);
  paintProfileDot(tab.querySelector<HTMLElement>('.workspace-tab-dot'), active?.tint);
}

/** Brief visual confirmation that the profile switched. */
function pulseProfileBrand(): void {
  brandLogo.classList.remove('profile-switched');
  // Force reflow so re-adding the class restarts the animation.
  void brandLogo.offsetWidth;
  brandLogo.classList.add('profile-switched');
}

/** Logo/hotkey action: go to the next profile (no-op with fewer than two). */
function cycleProfile(): void {
  if ((profilesState?.profiles.length ?? 0) < 2) return;
  attempt("whim couldn't switch profiles. Try again, or pick one in Settings.", async () => {
    // The profiles:changed broadcast updates the logo and tint.
    const { ok, message } = await whimAPI.cycleProfile();
    if (message) showStatus(message, !ok);
  });
}

function showProfiles(state: ProfilesState): void {
  profilesState = state;
  renderProfileBrand();
  renderWorkspaceTab();
  applyActiveProfileTint();
  settingsController?.renderProfilesSettings();
}

/** Pull profile state from main and refresh the logo, tint, and settings list. */
async function refreshProfiles(): Promise<void> {
  showProfiles(await whimAPI.listProfiles().catch(() => ({ profiles: [], activeProfileId: null })));
}

function handleProfilesChanged(state: ProfilesState): void {
  const switched = !!state.activeProfileId && state.activeProfileId !== profilesState?.activeProfileId;
  showProfiles(state);
  if (switched) pulseProfileBrand();
}

brandLogo.addEventListener('click', cycleProfile);
whimAPI.onProfilesChanged(handleProfilesChanged);
void refreshProfiles();

// ── Hotkeys ────────────────────────────────────────────
// Current hotkeys loaded from config — renderer-side cache
let currentHotkeys: Record<string, string> = { ...DEFAULT_HOTKEYS };

const hotkeyPlatform = navigator.platform;

async function loadHotkeys(): Promise<void> {
  try {
    const hotkeys = await whimAPI.getHotkeys();
    currentHotkeys = { ...hotkeys };
  } catch {
    currentHotkeys = { ...DEFAULT_HOTKEYS };
  }
  settingsController?.renderHotkeysTab();
  syncHotkeyLabels();
}

// Load hotkeys on init, and follow changes made from any other window
// (e.g. the settings popout) so renderer-level shortcuts don't go stale.
loadHotkeys();
whimAPI.onHotkeysChanged(() => { void loadHotkeys(); });

/**
 * Check if a KeyboardEvent matches an Electron accelerator string from the hotkey config.
 * e.g. matchesHotkey(e, 'toggleWindow') checks against currentHotkeys.toggleWindow
 */
function matchesHotkey(e: KeyboardEvent, hotkeyName: string): boolean {
  const accel = currentHotkeys[hotkeyName];
  if (!accel) return false;
  return eventMatchesAccelerator(e, accel, hotkeyPlatform);
}

// ── Spaces ──────────────────────────────────────────────
spaceStore.subscribe(() => {
  const { page, spaces } = spaceStore.getState();
  countEl.textContent = String(page?.counts.open ?? spaces.length);
});

/** Run something the user asked for, and say what went wrong if it did. */
function attempt(fallback: string, task: () => Promise<unknown>): void {
  void task().catch(error => {
    console.error('[app]', fallback, error);
    showStatus(describeError(error, { fallback }), true);
  });
}

/** Show a document: in a canvas window, or in this one where that is all there is. */
function openDocument(target: CanvasTarget, newWindow = false): void {
  if (isWebRemote()) void openCanvasTarget(target);
  else if (target.kind === 'page') whimAPI.openPageWindow(target);
  else if (newWindow) whimAPI.openNewCanvasWindow(target);
  else whimAPI.openCanvasWindow(target);
}

function openSpace(spaceId: string, newWindow = false): void {
  openDocument({ kind: 'space', id: spaceId, title: spaceStore.getSpace(spaceId)?.description ?? '' }, newWindow);
}

function toggleDone(spaceId: string): void {
  attempt("whim couldn't change that space. Try again.", async () => {
    const space = spaceStore.getSpace(spaceId) ?? await whimAPI.getSpace(spaceId);
    if (space?.status === 'done') {
      restoreToSpaces(spaceId);
      return;
    }
    await whimAPI.update(spaceId, { status: 'done' });
    await refreshSpaceActivity(whimAPI);
  });
}

function restoreToSpaces(spaceId: string): void {
  attempt("whim couldn't move that back to Spaces. Try again.", async () => {
    if (!await restoreSpace(whimAPI, spaceId)) throw new Error('not_found');
    showStatus('Moved back to Spaces.');
  });
}

function deleteSpace(spaceId: string): void {
  attempt("whim couldn't delete that space. Try again.", async () => {
    const title = spaceStore.getSpace(spaceId)?.description;
    if (!await askToConfirm({
      title: title ? `Delete “${title}”?` : 'Delete this space?',
      detail: 'Its canvas, pages and files are deleted for good.',
      confirm: 'Delete space',
      danger: true,
    })) return;
    unlessFailed(await whimAPI.delete(spaceId), "whim couldn't delete that space. Try again.");
    await refreshSpaceActivity(whimAPI);
  });
}

function setFocus(spaceId: string | null): void {
  // Not through the tracked API: a failure only matters at the next start, so it must not keep whim from closing.
  focusOn(window.whimAPI, spaceId).catch(() =>
    showStatus("whim couldn't save that, so it won't remember this space after a restart.", true));
}

/** Resolves with what to say if the date wasn't set. */
async function setDue(spaceId: string, text: string): Promise<string | null> {
  try {
    const due = text ? await whimAPI.resolveDate(text) : null;
    if (text && !due?.due_at_utc) return 'whim couldn’t tell which day that is. Try “Friday” or “12 January”.';
    const updated = await whimAPI.update(spaceId, { due_at: due?.due_at ?? null, due_at_utc: due?.due_at_utc ?? null });
    if (!updated) return 'This space was deleted.';
    spaceStore.upsertSpace(updated);
    void refreshSpaceActivity(whimAPI);
    return null;
  } catch (error) {
    return plainFailure(error, 'whim couldn’t save that date. Try again.');
  }
}

function openReport(spaceId: string, artifactId: string): void {
  attempt("whim couldn't open that report.", async () => {
    if (await openCanvasArtifact(whimAPI, spaceId, artifactId)) return;
    showStatus(isWebRemote() ? 'Reports open in the desktop app.' : 'That report is no longer there.', true);
  });
}

// Listen for recurrence evaluation results
let clearRecurrence: () => void = () => {};
whimAPI.onRecurrenceResult(({ spaceId, result }) => {
  if (!result.should_recur) return;
  clearRecurrence = status.show(`Repeats. Next due ${result.next_due || result.next_due_utc || 'soon'}.`, {
    lasting: true,
    actions: [{
      label: 'Don’t repeat',
      run: () => attempt("whim couldn't stop that from repeating. Try again.", () => whimAPI.dismissRecurrence(spaceId)),
    }],
  });
});

// Listen for recurrence being applied (after undo window)
whimAPI.onRecurrenceApplied(() => clearRecurrence());

// Listen for recall hints
whimAPI.onRecallHint(({ spaceId, match }) => {
  spaceStore.setRecallHint(spaceId, match);
  setTimeout(() => spaceStore.setRecallHint(spaceId, null), 5000);
});

// ── Workers ─────────────────────────────────────────────
const workerEvents = new Map<string, () => void>();

/** Follow what the workers on the list are doing, step by step. */
function followWorkers(): void {
  const live = new Set(agentStore.getState().agents
    .filter(({ status }) => status === 'running' || status === 'waiting-approval')
    .map(({ agentId }) => agentId));
  for (const [agentId, stop] of workerEvents) {
    if (live.has(agentId)) continue;
    stop();
    workerEvents.delete(agentId);
  }
  if (!isMainWindow || document.hidden || currentTab() !== 'agents') return;
  for (const agentId of live) {
    if (!workerEvents.has(agentId)) workerEvents.set(agentId, whimAPI.onChatEvent(agentId, event => noteStep(agentId, event)));
  }
}

function noteStep(agentId: string, event: any): void {
  const { type, toolCallId } = event;
  if (type === 'tool.start') {
    agentStore.putStep(agentId, { toolCallId, label: humanizeToolName(event.toolName || 'Working', event.args), status: 'running' });
    return;
  }
  const step = agentStore.getState().steps.get(agentId)?.find(known => known.toolCallId === toolCallId);
  if (!step) return;
  if (type === 'tool.progress' && event.message) agentStore.putStep(agentId, { ...step, label: String(event.message).slice(0, 160) });
  if (type === 'tool.complete') agentStore.putStep(agentId, { ...step, status: event.success ? 'done' : 'failed' });
}

agentStore.subscribe(() => {
  followWorkers();
  updateWorkersBadge();
});

function openWorker(agent: AgentListAllItem): void {
  if (agent.source !== 'cca') {
    void openAgentChat(agent.agentId);
    return;
  }
  attempt("whim couldn't find this worker's pull request. Try again.", async () => {
    const { url } = await whimAPI.getCloudJobStatus(agent.agentId);
    if (url) await whimAPI.openExternal(url);
    else showStatus("This worker hasn't opened a pull request yet.");
  });
}

function approveWorker(agentId: string, requestId: string, approved: boolean): void {
  attempt("whim couldn't send your answer. Try again.", async () => {
    await whimAPI.approveAgent(agentId, requestId, approved);
    agentStore.removePrompt(agentId, requestId);
  });
}

function deleteWorker(agentId: string): void {
  attempt("whim couldn't delete that worker. Try again.", async () => {
    const agent = agentStore.getAgent(agentId);
    const working = agent?.status === 'running' || agent?.status === 'waiting-approval';
    if (working && !await askToConfirm({
      title: 'Stop and delete this worker?',
      detail: 'It is still working. What it has written so far stays.',
      confirm: 'Delete worker',
      danger: true,
    })) return;
    await whimAPI.deleteAgentSession(agentId);
    agentStore.clearPrompts(agentId);
    await loadAgentsSnapshot(whimAPI, { invalidate: true });
  });
}

function toggleWorkerRemote(agent: AgentListAllItem, remote: { enabled: boolean; url?: string } | undefined): void {
  if (remote?.enabled && remote.url) {
    // The chat shows the link and how to turn it off.
    void openAgentChat(agent.agentId);
    return;
  }
  attempt("whim couldn't change remote control for this worker. Try again.", async () => {
    unlessFailed(remote?.enabled ? await whimAPI.disableRemote(agent.agentId) : await whimAPI.enableRemote(agent.agentId),
      "whim couldn't change remote control for this worker. Try again.");
  });
}

// ── Skills ──────────────────────────────────────────────
personaStore.subscribe(() => {
  const snapshot = personaStore.getState();
  personas = [...snapshot.personas];
  if (snapshot.hydrated && isMainWindow) {
    // Preserve main-window @agent initialization, but never persist an empty
    // fallback after a failed or deferred persona read.
    ensureDefaultAgent();
    personaStore.setPersonas(personas);
  }
});

function openSkill(skillId: string, newWindow = false): void {
  openDocument({ kind: 'skill', id: skillId, title: skillStore.getSkill(skillId)?.name ?? skillId }, newWindow);
}

function createNewSkill(): void {
  attempt("whim couldn't create that skill. Try again.", async () => {
    const name = await askForText({ title: 'Name your skill', confirm: 'Create skill' });
    if (!name) return;
    const skill = unlessFailed(await whimAPI.createSkill(name), "whim couldn't create that skill. Try again.");
    await loadSkillsSnapshot(whimAPI, { invalidate: true });
    openDocument({ kind: 'skill', id: skill.id, title: skill.name });
  });
}

function deleteSkill(skillId: string): void {
  attempt("whim couldn't delete that skill. Try again.", async () => {
    if (!await askToConfirm({
      title: `Delete “${skillStore.getSkill(skillId)?.name ?? skillId}”?`,
      detail: 'The skill and its schedule are deleted for good. Spaces it made stay.',
      confirm: 'Delete skill',
      danger: true,
    })) return;
    unlessFailed(await whimAPI.deleteSkill(skillId), "whim couldn't delete that skill. Try again.");
    await loadSkillsSnapshot(whimAPI, { invalidate: true });
  });
}

/** Make a space from a skill, run it there if asked to, and show it. */
async function runSkill(input: SkillInvocationInput): Promise<void> {
  const name = skillStore.getSkill(input.skillId)?.name ?? 'your skill';
  if (input.run) status.show(`Starting ${name}…`, { lasting: true });
  const result = await whimAPI.invokeSkill(input);
  if (!('space' in result)) {
    throw new Error(describeError(result.error, { fallback: `whim couldn't start ${name}. Try again.` }));
  }
  if (result.error) {
    showStatus(`whim made the space, but ${name} didn't start. ${describeError(result.error, { fallback: 'Choose “Run canvas” there to try again.' })}`, true);
  } else if (input.run) {
    showStatus(`${name} is running.`);
  } else {
    hideStatus();
  }
  void refreshSpaceActivity(whimAPI);
  if (result.space.id) openDocument({ kind: 'space', id: result.space.id, title: result.space.description ?? '' }, true);
}

/**
 * Run a skill immediately, from the skill card, its document or the schedule picker.
 *
 * A manual run deliberately leaves `next_run_at` alone: "run it now" answers a
 * question you have now, and silently pushing the schedule out a day is not
 * something the button says it does.
 */
function runSkillNow(skillId: string, source: 'skill-card' | 'skill-editor' = 'skill-card'): void {
  attempt("whim couldn't start that skill. Try again.", () => runSkill({ skillId, run: true, source }));
}

function openSchedulePicker(skillId: string): void {
  document.getElementById('schedule-picker-overlay')?.remove();
  const skill = skillStore.getSkill(skillId);
  if (!skill) {
    showStatus('That skill was deleted.', true);
    return;
  }
  const previousFocus = document.activeElement;
  const close = (): void => {
    overlay.remove();
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
  };
  const overlay = createSchedulePicker(skill, whimAPI, {
    onClose: close,
    onSaved: (saved) => {
      skillStore.setSkills(skillStore.getState().skills.map(item => item.id === saved.id ? saved : item));
      close();
      showStatus(saved.schedule ? 'Schedule saved.' : 'Schedule removed.');
      updateCanvasControls();
    },
    onRunNow: () => runSkillNow(skillId),
  });
  document.body.appendChild(overlay);
}

// ── Canvas view ─────────────────────────────────────────
const canvasView = element('canvas-view');
const canvasTitle = element('canvas-title');
const canvasScheduleIndicator = element<HTMLButtonElement>('canvas-schedule-indicator');
const canvasScheduleIndicatorLabel = element('canvas-schedule-indicator-label');
const canvasSaveStatus = element('canvas-save-status');
const canvasSaveBtn = element<HTMLButtonElement>('canvas-save');
const canvasRoot = element('canvas-root');
const canvasMessage = element('canvas-message');
const canvasWorkerTilesRoot = element('canvas-worker-tiles-root');
const canvasChatPane = element('canvas-chat-pane');
const canvasHistoryPanel = element('canvas-history-panel');
const canvasHistoryList = element('canvas-history-list');
const canvasPreviewBanner = element('canvas-preview-banner');
const canvasPreviewLabel = element('canvas-preview-label');
const canvasPreviewRestore = element<HTMLButtonElement>('canvas-preview-restore');
const canvasPinTopBtn = element<HTMLButtonElement>('canvas-pin-top');
const modeToggleRendered = element<HTMLButtonElement>('mode-toggle-rendered');
const modeToggleRaw = element<HTMLButtonElement>('mode-toggle-raw');
const canvasSkillChips = element('canvas-skill-chips');
const canvasSkillPicker = element('canvas-skill-picker');
const chatView = element('chat-view');

let canvasDirty = false;
let canvasLinkedSkillIds: string[] = [];
/** The earlier version on screen instead of the document, if there is one. */
let previewing: CanvasCommit | null = null;
/** Text that reached the file while its document was still opening. */
let arrived: { id: string; content: string } | null = null;
/** A space that was just made to write in. Copilot reads it once it closes, or it is discarded if nothing happened in it. */
let newSpace: { id: string; used: boolean } | null = null;

const SAVE_PROBLEMS = {
  fallback: "whim couldn't save this. Your changes are still here; try again.",
  recording_not_saved: "whim couldn't add your recording to this canvas. Try again, or it is lost.",
};

const documents = createDocumentSession({
  async read({ id }) {
    // Agents and skills only add to a document, so it opens without them.
    const extras = Promise.allSettled([loadCanvasSkills(), loadPersonasSnapshot(whimAPI, { force: true })]);
    await loadCanvasFeature();
    const result = await whimAPI.readCanvas(id);
    await extras;
    return result;
  },
  release: id => whimAPI.closeCanvas(id, null),

  loading({ target }) {
    arrived = null;
    const known = target.kind === 'space' ? spaceStore.getSpace(target.id)?.description
      : target.kind === 'skill' ? skillStore.getSkill(target.id)?.name : undefined;
    setCanvasHeaderTitle(target.title || known || (target.kind === 'page' ? target.page : 'Untitled'));
    showCanvasMessage('Opening…', true);
    updateCanvasControls();
    revealCanvasView();
  },

  show(doc, content) {
    const { id, target } = doc;
    if (arrived?.id === id) content = arrived.content;
    if (target.kind === 'space' && target.isNew) newSpace = { id, used: false };
    mountDocument(doc, content);
    updateCanvasControls();
    showLinkedSkills(content);
    // There is nothing to read in an empty document, only somewhere to write.
    if (isBlank(content)) focusCanvasEditor();
    if (target.kind === 'space') {
      mountCanvasWorkerPanel(canvasWorkerTilesRoot, canvasChatPane, {
        spaceId: id,
        onChatPaneToggle: () => {},
        onOpenCli: openAgentInCli,
      });
    }
    if (owningSpaceId(target)) {
      void refreshAgentDecorations();
      // Show the agents still working in this document's comments.
      void rehydrateCanvasAgents(id);
    }
  },

  unavailable(_doc, error) {
    updateCanvasControls();
    showCanvasMessage(describeError(error, { fallback: "whim couldn't open this. Close it and try again." }));
  },

  async leave({ id }, save) {
    // Nothing may be typed between the save and the close.
    canvasRoot.inert = true;
    try {
      const content = getCanvasContent();
      const result = save && !previewing ? await unmountCanvas() : { success: true };
      if (!result.success && !await askToConfirm({
        title: "This canvas isn't saved",
        detail: describeError(result.error, SAVE_PROBLEMS),
        confirm: 'Close without saving',
        cancel: 'Keep it open',
        danger: true,
      })) return false;
      await unmountCanvas(false);
      if (newSpace?.id === id) await readNewSpace(content);
      return true;
    } finally {
      canvasRoot.inert = false;
    }
  },

  async left({ id }) {
    while (closeCanvasPanels());
    showPreviewing(null);
    unmountCanvasWorkerPanel();
    clearAgentDecorations();
    resetCanvasAgentMaps();
    setCanvasDirty(false);
    canvasSaveStatus.textContent = '';
    canvasLinkedSkillIds = [];
    renderSkillChips();
    if (newSpace?.id !== id) return;
    const { used } = newSpace;
    newSpace = null;
    if (!used) await whimAPI.delete(id).catch(error => console.error('[canvas] could not discard a blank space', error));
  },
});

function loadCanvasSkills(): Promise<void> {
  return loadSkillsSnapshot(whimAPI, { force: true });
}

/** Still just as whim made it. */
function isBlank(content: string): boolean {
  const { body, threads } = splitComments(content);
  return threads.length === 0 && ['', `# ${DEFAULT_MARKDOWN_TITLE}`].includes(body.trim());
}

/** Whoever wrote in a new space is done, so Copilot can look for a due date in it. */
async function readNewSpace(content: string | null): Promise<void> {
  if (!newSpace || content !== null && isBlank(content)) return;
  const { id } = newSpace;
  newSpace = null;
  if (content === null) return; // There is no telling what is in it.
  await whimAPI.update(id, { body: splitComments(content).body.trim() })
    .catch(error => console.error('[canvas] a new space could not be read', error));
}

/** Put the open document, or an earlier version of it, in the editor. */
function mountDocument({ id, target }: WindowDocument, content: string, readOnly = false): void {
  const spaceId = owningSpaceId(target);
  const titleFallback = canvasTitle.textContent || 'Untitled';
  if (spaceId) setCanvasHeaderTitle(deriveMarkdownTitle(content, titleFallback));
  showCanvasMessage('');
  mountCanvas(canvasRoot, {
    spaceId: id,
    content,
    readOnly,
    theme: getResolvedTheme(),
    titleFallback,
    onTitleChange: spaceId ? (title) => {
      setCanvasHeaderTitle(title);
      if (target.kind === 'space' && !readOnly) spaceStore.updateSpaceTitle(id, title);
    } : undefined,
    personas,
    agentThreadStatuses: Array.from(canvasThreadAgentStatuses.values()),
    agentInteractions: Array.from(canvasAgentInteractions.values()),
    onDirtyChange: setCanvasDirty,
    onSaveStatus: showSaveStatus,
    ...(spaceId && !readOnly ? {
      onAgentMentioned: (event: MentionEvent) => launchMentionedAgents(id, event),
      onInlineMention: (handle: string, lineMarkdown: string, lineNumber: number) =>
        launchInlineMention(id, handle, lineMarkdown, lineNumber),
      onForkSelection: (markdown: string) => attempt("whim couldn't make a space from that. Try again.", async () => {
        const space = unlessFailed(await whimAPI.create({ body: markdown }), "whim couldn't make a space from that. Try again.");
        openDocument({ kind: 'space', id: space.id, title: space.description }, true);
      }),
      onExtractToPage: (markdown: string, replaceSelection: (markdown: string) => void) =>
        extractToPage(spaceId, markdown, replaceSelection),
    } : {}),
  });
  updateModeToggleUI('rendered');
}

let clearSaveProblem: () => void = () => {};

/** Progress stays by the title. A problem has to be seen, so it goes where problems go. */
function showSaveStatus(text: string): void {
  const routine = /^(?:Saving|Saved|$)/.test(text);
  canvasSaveStatus.textContent = routine ? text : '';
  clearSaveProblem();
  if (!routine) clearSaveProblem = status.show(text, { error: true });
}

function setCanvasDirty(dirty: boolean): void {
  canvasDirty = dirty;
  canvasSaveBtn.classList.toggle('hidden', !dirty);
}

function showCanvasMessage(text: string, opening = false): void {
  canvasMessage.textContent = text;
  canvasMessage.classList.toggle('hidden', !text);
  canvasMessage.classList.toggle('opening', opening);
}

let beneathCanvas = mainView;
let focusBeneathCanvas: HTMLElement | null = null;

/**
 * Give the window over to the canvas, and take it back again.
 *
 * The popout does this once at startup because the canvas is all it ever
 * shows. Inline — which is how a browser sees it — the canvas shares one
 * window with the lists and the chat, and covers whichever it was opened from.
 */
function revealCanvasView(): void {
  if (canvasIsInline && canvasView.classList.contains('hidden')) {
    beneathCanvas = chatView.classList.contains('hidden') ? mainView : chatView;
    focusBeneathCanvas = document.activeElement as HTMLElement | null;
    beneathCanvas.classList.add('hidden');
  }
  canvasView.classList.remove('hidden');
}

function hideInlineCanvas(): void {
  canvasView.classList.add('hidden');
  beneathCanvas.classList.remove('hidden');
  if (focusBeneathCanvas?.isConnected) focusBeneathCanvas.focus();
}

function setCanvasHeaderTitle(title: string): void {
  const displayTitle = title.trim() || 'Untitled';
  canvasTitle.textContent = displayTitle;
  if (isCanvasMode) {
    whimAPI.updateCanvasWindowTitle(displayTitle);
  }
}

/** Open a document in this window, saving and closing the one it shows. */
async function openCanvasTarget(target: CanvasTarget): Promise<void> {
  await documents.open(target);
}

/** Close the document, and with it the window or the part of the page it was in. */
async function closeCanvas(): Promise<void> {
  if (!await documents.close()) return;
  showCanvasMessage('');
  if (shouldCloseWindowOnCanvasClose({ isWebRemote: isWebRemote() })) window.close();
  else hideInlineCanvas();
}

// Where the canvas shares its window with the lists, links in a document open
// here. Elsewhere the main process decides which window shows what.
if (canvasIsInline) (window as any).openCanvasTarget = openCanvasTarget;

whimAPI.onCanvasContentUpdated(({ spaceId: id, content }) => {
  if (documents.current()?.id !== id) {
    arrived = { id, content };
    return;
  }
  if (!previewing) replaceCanvasContent(content);
  showLinkedSkills(content);
});

whimAPI.onSpaceTitleUpdated(({ spaceId, title }) => {
  if (documents.current()?.id === spaceId && !previewing) setCanvasHeaderTitle(title);
});

whimAPI.onSpaceDeleted(({ spaceId }) => {
  if (owningSpaceId(documents.current()?.target ?? null) !== spaceId) return;
  newSpace = null;
  if (canvasDirty) {
    // The last thing typed isn't in any file now. Leave it where it can be copied.
    showStatus('This space was deleted. Copy your text to keep it.', true);
    return;
  }
  void documents.discard().then(() => {
    updateCanvasControls();
    showCanvasMessage('This space was deleted.');
  });
});

canvasSaveBtn.addEventListener('click', () => void saveCanvasEditor());
canvasSaveBtn.title = /mac/i.test(hotkeyPlatform) ? 'Save (⌘S)' : 'Save (Ctrl+S)';
element('canvas-back').addEventListener('click', () => void closeCanvas());

// ── Canvas menus ────────────────────────────────────────
interface Menu { isOpen(): boolean; close(): void }
const menus: Menu[] = [];

/** A button with a list of actions under it. Only one is open at a time. */
function createMenu(trigger: HTMLElement, dropdown: HTMLElement, onOpen: () => void): void {
  const isOpen = (): boolean => !dropdown.classList.contains('hidden');
  const close = (): void => {
    if (!isOpen()) return;
    if (dropdown.contains(document.activeElement)) trigger.focus();
    dropdown.classList.add('hidden');
    trigger.setAttribute('aria-expanded', 'false');
  };
  const items = (): HTMLElement[] => [...dropdown.querySelectorAll<HTMLElement>('button')].filter(item => !item.closest('.hidden'));

  trigger.setAttribute('aria-expanded', 'false');
  trigger.addEventListener('click', (e) => {
    if (isOpen()) {
      close();
      return;
    }
    for (const menu of menus) menu.close();
    onOpen();
    dropdown.classList.remove('hidden');
    trigger.setAttribute('aria-expanded', 'true');
    // Opened from the keyboard, so the next key is for the menu.
    if (e.detail === 0) items()[0]?.focus();
  });
  dropdown.addEventListener('click', (e) => { if ((e.target as Element).closest('button')) close(); });
  dropdown.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    e.stopPropagation();
    const all = items();
    const index = all.indexOf(document.activeElement as HTMLElement);
    all[(index + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
  });
  document.addEventListener('click', (e) => { if (!trigger.parentElement!.contains(e.target as Node)) close(); });
  menus.push({ isOpen, close });
}

/** Close whatever is open on top of the document. False if nothing was. */
function closeCanvasPanels(): boolean {
  const menu = menus.find(({ isOpen }) => isOpen());
  if (menu) menu.close();
  else if (!canvasSkillPicker.classList.contains('hidden')) canvasSkillPicker.classList.add('hidden');
  else if (historyPanelOpen) closeHistoryPanel();
  else if (isCanvasChatPaneOpen()) closeCanvasChatPane();
  else return false;
  return true;
}

createMenu(element('canvas-menu-btn'), element('canvas-menu-dropdown'), () => void renderPages());
createMenu(element('canvas-share-btn'), element('canvas-share-dropdown'), () => void renderShareDestinations());

function menuItem(iconName: string, label: string, run: () => void): HTMLButtonElement {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'canvas-menu-item';
  item.append(icon(iconName, 'canvas-menu-icon'), textElement('span', 'canvas-menu-label', label));
  item.addEventListener('click', run);
  return item;
}

/** Show the buttons and menu items that mean something for the open document. */
function updateCanvasControls(): void {
  const target = documents.current()?.target;
  for (const control of canvasView.querySelectorAll<HTMLElement>('[data-for]')) {
    control.classList.toggle('hidden', !target || !control.dataset.for!.split(' ').includes(target.kind));
  }
  element('canvas-launch-label').textContent = target?.kind === 'skill' ? 'Run skill' : 'Run canvas';

  const skill = target?.kind === 'skill' ? skillStore.getSkill(target.id) : undefined;
  element('canvas-schedule-label').textContent = skill?.schedule ? 'Edit schedule…' : 'Set schedule…';
  canvasScheduleIndicator.classList.toggle('hidden', !skill?.schedule);
  if (skill?.schedule) {
    const label = formatScheduleLabel(skill.schedule, skill.schedule_time, skill.schedule_day, skill.schedule_details?.timeZone);
    canvasScheduleIndicatorLabel.textContent = label;
    canvasScheduleIndicator.title = [
      `Scheduled: ${label}`,
      skill.next_run_at && `Next: ${formatScheduleDate(skill.next_run_at)}`,
      skill.last_run_at && `Last run: ${formatScheduleDate(skill.last_run_at)}`,
    ].filter(Boolean).join('\n');
  }
}

/** Do something with the open document, if it is one of these kinds. */
function onCanvasAction<K extends CanvasTarget['kind']>(
  id: string, kinds: K[], act: (target: Extract<CanvasTarget, { kind: K }>) => void,
): void {
  element(id).addEventListener('click', () => {
    const target = documents.current()?.target;
    if (target && (kinds as string[]).includes(target.kind)) act(target as Extract<CanvasTarget, { kind: K }>);
  });
}

/** Save, so whoever works on the file next sees what is on screen. */
async function saveOrThrow(save = saveCanvasEditor): Promise<void> {
  const result = await save();
  if (!result.success) throw new Error(describeError(result.error, SAVE_PROBLEMS));
}

onCanvasAction('canvas-open-folder', ['space', 'page', 'skill'], target =>
  attempt("whim couldn't open that folder.", async () => unlessFailed(await (target.kind === 'skill'
    ? whimAPI.openSkillFolder(target.id) : whimAPI.openSpaceFolder(owningSpaceId(target)!)), "whim couldn't open that folder.")));

for (const id of ['canvas-launch', 'canvas-skill-launch']) {
  onCanvasAction(id, ['space', 'skill'], target => {
    if (target.kind === 'skill') {
      attempt("whim couldn't start that skill. Try again.", async () => {
        await saveOrThrow();
        await runSkill({ skillId: target.id, run: true, source: 'skill-editor' });
      });
      return;
    }
    attempt("whim couldn't start a worker. Try again.", async () => {
      await saveOrThrow();
      if (newSpace) newSpace.used = true;
      unlessFailed(await whimAPI.launchDocumentAgent(target.id), "whim couldn't start a worker. Try again.");
      showStatus('A worker is on it.');
    });
  });
}

onCanvasAction('canvas-mark-complete', ['space'], ({ id }) =>
  attempt("whim couldn't mark this as done. Try again.", async () => {
    await saveOrThrow();
    newSpace = null;
    if (!await whimAPI.update(id, { status: 'done' })) throw new Error('not_found');
    await closeCanvas();
    showStatus('Done. You can find it under Activity.');
  }));

for (const id of ['canvas-schedule', 'canvas-schedule-indicator']) {
  onCanvasAction(id, ['skill'], target => openSchedulePicker(target.id));
}

/** Fill a document that was just made. */
async function fillDocument(id: string, content: string): Promise<CanvasSaveResult> {
  const made = await whimAPI.readCanvas(id);
  try {
    return made.error ? { success: false, error: made.error } : await whimAPI.writeCanvas(id, content, made.content);
  } finally {
    void whimAPI.closeCanvas(id, null);
  }
}

onCanvasAction('canvas-save-as-skill', ['space', 'page'], () =>
  attempt("whim couldn't save this as a skill. Try again.", async () => {
    const content = getCanvasContent();
    if (content === null) return;
    const name = await askForText({
      title: 'Save as a skill',
      detail: 'A copy of this canvas becomes a skill you can run again.',
      confirm: 'Save skill',
      value: canvasTitle.textContent ?? '',
    });
    if (!name) return;
    const skill = unlessFailed(await whimAPI.createSkill(name), "whim couldn't save this as a skill. Try again.");
    // What links this space to other skills and runs isn't part of the skill.
    const { frontmatter: { skills: _, skill_invocation: __, ...properties }, body } =
      parseFrontmatter<Record<string, unknown>>(splitComments(content).body);
    const saved = await fillDocument(documentId({ kind: 'skill', id: skill.id, title: name }),
      serializeFrontmatter({ description: '', ...properties, name }, body));
    if (!saved.success) throw new Error("whim made the skill, but couldn't copy your text into it. Open it from Skills and paste the text.");
    status.show('Saved as a skill.', {
      actions: [{ label: 'Open', run: () => openDocument({ kind: 'skill', id: skill.id, title: name }, true) }],
    });
  }));

// ── Pages ───────────────────────────────────────────────
function openPage(spaceId: string, page: string, title = page): void {
  openDocument({ kind: 'page', spaceId, page, title });
}

/** List the pages of the space this document belongs to. */
async function renderPages(): Promise<void> {
  const list = element('canvas-pages');
  list.replaceChildren();
  const doc = documents.current();
  const spaceId = owningSpaceId(doc?.target ?? null);
  if (!spaceId) return;
  const { pages } = await whimAPI.listPages(spaceId).catch(() => ({ pages: [] }));
  if (documents.current() !== doc) return;
  const here = doc!.target.kind === 'page' ? doc!.target.page : null;
  list.replaceChildren(
    ...(here ? [menuItem('corner-left-up', 'Back to the canvas', () => openSpace(spaceId))] : []),
    ...pages.filter(page => page !== here).map(page =>
      menuItem('file-text', page.charAt(0).toUpperCase() + page.slice(1).replace(/-/g, ' '), () => openPage(spaceId, page))),
  );
}

/** Make a page and link to it from here, so it can be found again. */
function createPage(): void {
  const doc = documents.current();
  const spaceId = owningSpaceId(doc?.target ?? null);
  if (!spaceId || previewing) return;
  attempt("whim couldn't make that page. Try again.", async () => {
    const name = await askForText({ title: 'Name the new page', confirm: 'Create page' });
    if (!name) return;
    const { success, page, error } = await whimAPI.createPage(spaceId, name);
    if (!success) throw new Error(error);
    if (newSpace) newSpace.used = true;
    if (documents.current() === doc) appendCanvasLink(name, `${page}.md`);
    openPage(spaceId, page, name);
  });
}

onCanvasAction('canvas-new-page', ['space', 'page'], createPage);

/** Move the selection to a page of its own and leave a link in its place. */
function extractToPage(spaceId: string, markdown: string, replaceSelection: (markdown: string) => void): void {
  attempt("whim couldn't move that to a page. Try again.", async () => {
    const title = deriveMarkdownTitle(markdown, 'Page').split(' ').slice(0, 5).join(' ');
    // Page names become file names, which take Latin letters and digits only.
    const name = /[a-z0-9]/i.test(title) ? title : 'Page';
    let made = await whimAPI.createPage(spaceId, name);
    for (let n = 2; !made.success && /already.exists/i.test(made.error ?? '') && n < 100; n++) {
      made = await whimAPI.createPage(spaceId, `${name} ${n}`);
    }
    if (!made.success) throw new Error(made.error);
    const id = documentId({ kind: 'page', spaceId, page: made.page, title });
    const saved = await fillDocument(id, ensureMarkdownH1Title(markdown, title).content);
    // The text leaves this document only once it is safe in the other one.
    if (!saved.success) throw new Error('fill_failed');
    replaceSelection(markdownLink(title, `${made.page}.md`));
    openPage(spaceId, made.page, title);
  });
}

// ── Canvas sharing ──────────────────────────────────────
let sharing = false;

/** Send the open document somewhere. `send` answers with what to say about it. */
function share(send: (id: string) => Promise<string>): void {
  const id = documents.current()?.id;
  if (!id || sharing) return;
  sharing = true;
  attempt("whim couldn't share this canvas. Try again.", async () => {
    try {
      await saveOrThrow();
      const outcome = await send(id);
      if (outcome) showStatus(outcome);
      else hideStatus();
    } finally {
      sharing = false;
    }
  });
}

for (const button of element('canvas-share-dropdown').querySelectorAll<HTMLElement>('[data-share-format]')) {
  button.addEventListener('click', () => share(async (id) => {
    status.show('Getting your file ready…', { lasting: true });
    const result = unlessFailed(await whimAPI.shareCanvas(id, button.dataset.shareFormat as ExportFormat),
      "whim couldn't make that file. Try another format.");
    // Otherwise the system's own share sheet is open, and says it all.
    return result.method === 'reveal' ? 'Your file is ready. It is selected in the folder that just opened.' : '';
  }));
}

async function renderShareDestinations(): Promise<void> {
  const list = element('canvas-share-destinations');
  const destinations = await whimAPI.listExportDestinations().catch(() => []);
  if (destinations.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'canvas-share-dest-empty';
    empty.textContent = 'No folders yet. Add a synced folder (OneDrive, Google Drive…) in Settings to keep copies there.';
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...destinations.map(({ id: destination, label, path, defaultFormat }) => {
    const item = menuItem('folder', label, () => share(async (id) => {
      status.show(`Saving to ${label}…`, { lasting: true });
      unlessFailed(await whimAPI.exportCanvasToDestination(id, destination), `whim couldn't save to ${label}. Try again.`);
      return `Saved to ${label}.`;
    }));
    const format = document.createElement('span');
    format.className = 'canvas-share-dest-format';
    format.textContent = defaultFormat;
    item.append(format);
    item.title = `Save a ${defaultFormat.toUpperCase()} copy to ${path}`;
    return item;
  }));
}

element('canvas-copy-md').addEventListener('click', () => {
  const content = getCanvasContent();
  if (!content?.trim()) {
    showStatus('There is nothing to copy yet.');
    return;
  }
  navigator.clipboard.writeText(content).then(
    () => showStatus('Copied as Markdown.'),
    () => showStatus("whim couldn't copy that. Try again.", true),
  );
});

element('canvas-share-manage-dest').addEventListener('click', () => whimAPI.openSettingsWindow({ tab: 'general' }));

// ── Skills linked to a canvas ───────────────────────────

/** Read the `skills` property. The user can type anything there. */
function linkedSkillIds(content: string): string[] {
  const { skills } = parseFrontmatter<{ skills?: unknown }>(content).frontmatter;
  return (Array.isArray(skills) ? skills : [skills]).filter((id): id is string => typeof id === 'string' && id !== '');
}

function showLinkedSkills(content: string): void {
  canvasLinkedSkillIds = documents.current()?.target.kind === 'space' ? linkedSkillIds(content) : [];
  renderSkillChips();
}

function linkSkills(skillIds: string[]): void {
  const content = getCanvasContent();
  if (content === null || previewing) return;
  const properties = tryParseFrontmatter<Record<string, unknown>>(content)?.frontmatter;
  if (!properties) {
    showStatus('The properties at the top of this canvas have a mistake in them. Fix that first, then link the skill.', true);
    return;
  }
  const { skills: _, ...rest } = properties;
  updateCanvasFrontmatter(skillIds.length > 0 ? { ...rest, skills: skillIds } : rest);
  canvasLinkedSkillIds = skillIds;
  renderSkillChips();
}

function textElement(tag: 'span' | 'div' | 'kbd', className: string, text: string): HTMLElement {
  const holder = document.createElement(tag);
  if (className) holder.className = className;
  holder.textContent = text;
  return holder;
}

/** Render clickable chips for linked skills. */
function renderSkillChips(): void {
  canvasSkillChips.classList.toggle('hidden', canvasLinkedSkillIds.length === 0);
  canvasSkillChips.replaceChildren(...canvasLinkedSkillIds.map(id => {
    const skill = skillStore.getSkill(id);
    const name = skill?.name ?? id;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'skill-chip';
    chip.title = `Open the skill ${name}`;
    chip.append(textElement('span', 'skill-chip-emoji', skill?.emoji || '🧩'), textElement('span', 'skill-chip-name', name));
    chip.addEventListener('click', () => openSkill(id, true));
    return chip;
  }));
}

function skillPickerItem({ id, name, emoji, description }: Skill): HTMLElement {
  const item = document.createElement('label');
  item.className = 'skill-picker-item';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'skill-picker-checkbox';
  checkbox.checked = canvasLinkedSkillIds.includes(id);
  checkbox.addEventListener('change', () => {
    const others = canvasLinkedSkillIds.filter(linked => linked !== id);
    linkSkills(checkbox.checked ? [...others, id] : others);
    checkbox.checked = canvasLinkedSkillIds.includes(id);
  });
  const info = document.createElement('div');
  info.className = 'skill-picker-info';
  info.append(textElement('div', 'skill-picker-name', name));
  if (description) info.append(textElement('div', 'skill-picker-desc', description.length > 60 ? `${description.slice(0, 57)}…` : description));
  item.append(checkbox, textElement('span', 'skill-picker-emoji', emoji || '🧩'), info);
  return item;
}

async function openSkillPicker(): Promise<void> {
  await loadCanvasSkills().catch(() => {});
  const header = document.createElement('div');
  header.className = 'skill-picker-header';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'row-action';
  close.append(icon('x'));
  close.setAttribute('aria-label', 'Close');
  close.addEventListener('click', () => canvasSkillPicker.classList.add('hidden'));
  header.append(textElement('span', 'skill-picker-title', 'Link skills'), close);

  const { skills } = skillStore.getState();
  const list = document.createElement('div');
  if (skills.length > 0) {
    list.className = 'skill-picker-list';
    list.append(...skills.map(skillPickerItem));
  } else {
    list.className = 'skill-picker-empty';
    list.textContent = 'No skills yet. Create one from the Skills tab first.';
  }
  canvasSkillPicker.replaceChildren(header, list);
  canvasSkillPicker.classList.remove('hidden');
  (list.querySelector('input') ?? close).focus();
}

onCanvasAction('canvas-manage-skills', ['space'], () => void openSkillPicker());

// ── Version history ─────────────────────────────────────
let historyPanelOpen = false;

async function openHistoryPanel(): Promise<void> {
  const doc = documents.current();
  if (doc?.target.kind !== 'space' && doc?.target.kind !== 'page') return;
  if (!historyPanelOpen) {
    historyPanelOpen = true;
    closeCanvasChatPane();
    canvasHistoryPanel.classList.remove('hidden');
    canvasHistoryList.replaceChildren(textElement('div', 'history-loading', 'Loading…'));
    element('canvas-history-close').focus();
  }
  const { commits, unavailable, error } = await whimAPI.canvasHistory(doc.id)
    .catch(() => ({ commits: [] as CanvasCommit[], unavailable: undefined, error: "whim couldn't load earlier versions. Close this and try again." }));
  if (documents.current() !== doc || !historyPanelOpen) return;
  if (commits.length === 0) {
    canvasHistoryList.replaceChildren(unavailable && !error ? historyOffer(unavailable) : textElement('div', 'history-empty',
      error ?? 'No earlier versions yet. whim keeps one each time you finish editing.'));
    return;
  }
  canvasHistoryList.replaceChildren(...commits.map(createHistoryItem));
  markPreviewedVersion();
}

/** What it takes to have earlier versions in a workspace that has none. */
function historyOffer(why: 'not-a-repo' | 'git-not-found'): HTMLElement {
  if (why === 'not-a-repo' && isWebRemote()) {
    return textElement('div', 'history-empty', 'This workspace has no version history. You can turn it on in the whim app.');
  }
  const offer = textElement('div', 'history-empty', why === 'not-a-repo'
    ? 'whim can keep earlier versions with Git. It saves a copy of everything in this workspace now, and of each change from then on.'
    : 'whim keeps earlier versions with Git, which is not on this computer yet.');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'preview-banner-btn restore';
  button.textContent = why === 'not-a-repo' ? 'Turn on version history' : 'Get Git';
  button.addEventListener('click', () => {
    if (why === 'git-not-found') {
      void whimAPI.openExternal('https://git-scm.com/downloads');
      return;
    }
    button.disabled = true;
    attempt("whim couldn't turn on version history. Try again.", async () => {
      try {
        unlessFailed(await whimAPI.startHistory(), "whim couldn't turn on version history. Try again.");
        await openHistoryPanel();
      } finally {
        button.disabled = false;
      }
    });
  });
  offer.append(button);
  return offer;
}

function closeHistoryPanel(): void {
  historyPanelOpen = false;
  if (canvasHistoryPanel.contains(document.activeElement)) element('canvas-menu-btn').focus();
  canvasHistoryPanel.classList.add('hidden');
  leavePreview();
}

function createHistoryItem(commit: CanvasCommit): HTMLElement {
  const item = document.createElement('div');
  item.className = 'history-item';
  item.dataset.sha = commit.sha;

  const note = versionNote(commit);
  item.append(
    textElement('div', 'history-item-date', versionDate(commit)),
    textElement('div', 'history-item-note', note ? `${commit.relativeDate} · ${note}` : commit.relativeDate),
  );

  const actions = document.createElement('div');
  actions.className = 'history-item-actions';
  const button = (label: string, run: (button: HTMLButtonElement) => void): void => {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    control.setAttribute('aria-label', `${label} the version of ${versionDate(commit)}`);
    control.addEventListener('click', (e) => { e.stopPropagation(); run(control); });
    actions.append(control);
  };
  button('View', () => enterPreview(commit));
  button('Restore', control => restoreVersion(commit, control));
  item.append(actions);

  // Clicking the item itself also triggers preview
  item.addEventListener('click', () => enterPreview(commit));
  return item;
}

function markPreviewedVersion(): void {
  for (const item of canvasHistoryList.querySelectorAll<HTMLElement>('.history-item')) {
    item.classList.toggle('previewing', item.dataset.sha === previewing?.sha);
  }
}

function showPreviewing(commit: CanvasCommit | null): void {
  previewing = commit;
  canvasPreviewLabel.textContent = commit ? `Viewing the version of ${versionDate(commit)}` : '';
  canvasPreviewBanner.classList.toggle('hidden', !commit);
  canvasView.classList.toggle('previewing', !!commit);
  markPreviewedVersion();
}

/** Change what the editor shows for the open document. Nothing opens or closes meanwhile. */
function changeVersion(fallback: string, change: (doc: WindowDocument) => Promise<void>): void {
  attempt(fallback, () => documents.change(change));
}

function enterPreview(commit: CanvasCommit): void {
  const fallback = "whim couldn't load that version. Try again.";
  changeVersion(fallback, async (doc) => {
    const version = await whimAPI.canvasPreviewVersion(doc.id, commit.sha);
    if (version.error) throw new Error(describeError(version.error, { fallback }));
    if (!previewing) {
      const saved = await unmountCanvas();
      if (!saved.success) throw new Error(describeError(saved.error, SAVE_PROBLEMS));
      setCanvasDirty(false);
    }
    mountDocument(doc, version.content, true);
    showPreviewing(commit);
  });
}

function leavePreview(): void {
  changeVersion("whim couldn't load the current version. Close this canvas and open it again.", async (doc) => {
    if (previewing) await showCurrentVersion(doc);
  });
}

/** Load the document again. Its file is the only place the current text is kept. */
async function showCurrentVersion(doc: WindowDocument): Promise<void> {
  const result = await whimAPI.readCanvas(doc.id);
  if (result.error) throw new Error(result.error);
  await unmountCanvas(false);
  showPreviewing(null);
  mountDocument(doc, result.content);
  showLinkedSkills(result.content);
}

function restoreVersion(commit: CanvasCommit, button: HTMLButtonElement): void {
  const fallback = "whim couldn't restore that version. Your current text hasn't changed.";
  changeVersion(fallback, async (doc) => {
    button.disabled = true;
    // Text typed from here on would be lost.
    canvasRoot.inert = true;
    try {
      if (!previewing) await saveOrThrow();
      const restored = await whimAPI.canvasRestore(doc.id, commit.sha);
      if (!restored.success) throw new Error(describeError(restored.error, { fallback }));
      await showCurrentVersion(doc);
      showStatus(`Restored the version of ${versionDate(commit)}.`);
    } finally {
      button.disabled = false;
      canvasRoot.inert = false;
    }
  });
}

element('canvas-preview-back').addEventListener('click', leavePreview);
canvasPreviewRestore.addEventListener('click', () => { if (previewing) restoreVersion(previewing, canvasPreviewRestore); });
onCanvasAction('canvas-history-btn', ['space', 'page'], () => void openHistoryPanel());
element('canvas-history-close').addEventListener('click', closeHistoryPanel);

// Refresh history panel when a new auto-commit happens
whimAPI.onWorkspaceCommitted(() => { if (historyPanelOpen) void openHistoryPanel(); });

// ── Rendered and raw ────────────────────────────────────
function updateModeToggleUI(mode: string): void {
  for (const [button, own] of [[modeToggleRendered, 'rendered'], [modeToggleRaw, 'raw']] as const) {
    button.classList.toggle('active', mode === own);
    button.setAttribute('aria-pressed', String(mode === own));
  }
}

for (const [button, mode] of [[modeToggleRendered, 'rendered'], [modeToggleRaw, 'raw']] as const) {
  button.addEventListener('click', () => {
    if (!documents.current() || getCanvasEditorMode() === mode) return;
    updateModeToggleUI(toggleCanvasMode().mode);
  });
}

// ── Agents mentioned in a canvas ────────────────────────
const MENTION_LAUNCH_DEDUPE_MS = 15_000;
const mentionLaunchDedupeTimers = new Map<string, ReturnType<typeof setTimeout>>();

function reserveMentionLaunch(key: string): boolean {
  if (mentionLaunchDedupeTimers.has(key)) return false;
  const timer = setTimeout(() => {
    mentionLaunchDedupeTimers.delete(key);
  }, MENTION_LAUNCH_DEDUPE_MS);
  mentionLaunchDedupeTimers.set(key, timer);
  return true;
}

function releaseMentionLaunch(key: string): void {
  const timer = mentionLaunchDedupeTimers.get(key);
  if (timer) clearTimeout(timer);
  mentionLaunchDedupeTimers.delete(key);
}

function mentionAnchorKey(anchor: { prefix?: string; suffix?: string }): string {
  return `${normalizeMentionLaunchText(anchor.prefix ?? '')}|${normalizeMentionLaunchText(anchor.suffix ?? '')}`;
}

function showMentionLaunchError(handle: string, error: unknown): void {
  showStatus(describeError(error, { fallback: `whim couldn't start @${handle}. Try again.` }), true);
}

function beginOptimisticAgentDecoration(key: string, text: string): string | null {
  const decorationText = text.trim();
  if (!decorationText) return null;
  const optimisticId = `optimistic:${key}`;
  agentDecorationMap.set(optimisticId, { status: 'running', decorationText });
  syncCanvasDecorations();
  return optimisticId;
}

function clearOptimisticAgentDecoration(optimisticId: string | null): void {
  if (!optimisticId) return;
  if (agentDecorationMap.delete(optimisticId)) syncCanvasDecorations();
}

function beginOptimisticThreadStatus(key: string, threadId: string, handle: string): string {
  const optimisticId = `optimistic:${key}`;
  canvasAgentRawStatus.set(optimisticId, 'running');
  canvasThreadAgentStatuses.set(threadId, {
    threadId,
    agentId: optimisticId,
    status: 'starting',
    label: `@${handle} is starting…`,
  });
  syncCanvasAgentThreadStatuses();
  return optimisticId;
}

function clearOptimisticThreadStatus(threadId: string, optimisticId: string | null): void {
  if (!optimisticId) return;
  const existing = canvasThreadAgentStatuses.get(threadId);
  if (existing?.agentId === optimisticId) canvasThreadAgentStatuses.delete(threadId);
  commentThreadAgents.delete(optimisticId);
  commentThreadByAgent.delete(optimisticId);
  canvasAgentRawStatus.delete(optimisticId);
  syncCanvasAgentThreadStatuses();
}

function inlineMentionAnchor(handle: string, lineMarkdown: string): { prefix?: string; suffix?: string } {
  const token = `@${handle}`;
  const idx = lineMarkdown.indexOf(token);
  if (idx < 0) return {};
  const end = idx + token.length;
  return {
    prefix: lineMarkdown.slice(Math.max(0, end - 32), end),
    suffix: lineMarkdown.slice(end, end + 32),
  };
}

function launchMentionedAgents(targetSpaceId: string, event: MentionEvent): void {
  for (const handle of event.handles) {
    const key = [
      'comment',
      targetSpaceId,
      event.threadId ?? '',
      handle,
      normalizeMentionLaunchText(event.commentBody),
      normalizeMentionLaunchText(event.quote),
      mentionAnchorKey(event.anchor),
    ].join(':');
    if (!reserveMentionLaunch(key)) continue;
    const optimisticId = event.threadId ? beginOptimisticThreadStatus(key, event.threadId, handle) : null;
    void whimAPI.launchCommentAgent(
      targetSpaceId,
      event.commentBody,
      event.quote,
      { quote: event.quote, ...event.anchor },
      handle,
      event.threadId,
    ).then((result) => {
      if ('error' in result) {
        clearOptimisticThreadStatus(event.threadId ?? '', optimisticId);
        releaseMentionLaunch(key);
        showMentionLaunchError(handle, result.error);
        return;
      }
      if (event.threadId) {
        setTimeout(() => clearOptimisticThreadStatus(event.threadId!, optimisticId), 1500);
      }
    }).catch((err) => {
      clearOptimisticThreadStatus(event.threadId ?? '', optimisticId);
      releaseMentionLaunch(key);
      showMentionLaunchError(handle, err);
    });
  }
}

function launchInlineMention(targetSpaceId: string, handle: string, lineMarkdown: string, lineNumber: number): void {
  const normalizedLine = normalizeMentionLaunchText(lineMarkdown);
  const key = ['inline', targetSpaceId, handle, lineNumber, normalizedLine].join(':');
  if (!reserveMentionLaunch(key)) return;
  const optimisticId = beginOptimisticAgentDecoration(key, lineMarkdown.trim() || `@${handle}`);
  void whimAPI.launchCommentAgent(
    targetSpaceId,
    lineMarkdown,
    lineMarkdown,
    { quote: lineMarkdown, ...inlineMentionAnchor(handle, lineMarkdown) },
    handle,
    null,
  ).then((result) => {
    if ('error' in result) {
      clearOptimisticAgentDecoration(optimisticId);
      releaseMentionLaunch(key);
      showMentionLaunchError(handle, result.error);
      return;
    }
    setTimeout(() => clearOptimisticAgentDecoration(optimisticId), 1500);
    void refreshAgentDecorations();
  }).catch((err) => {
    clearOptimisticAgentDecoration(optimisticId);
    releaseMentionLaunch(key);
    showMentionLaunchError(handle, err);
  });
}

// ── Worker chat ─────────────────────────────────────────
const chatRoot = element('chat-root');
let chatOpenRequest = 0;

const isChatOpen = (): boolean => !chatView.classList.contains('hidden');

/** Continue a worker's session in the Copilot CLI, saying why when it can't. */
function openAgentInCli(agentId: string): void {
  const fallback = "whim couldn't open this worker in the Copilot CLI. Try again.";
  attempt(fallback, async () => {
    const { error } = await whimAPI.openAgentCli(agentId);
    if (error) throw new Error(error);
  });
}

/** Show a worker's chat over the lists, or an empty one to start a worker from. */
async function openAgentChat(agentId?: string): Promise<void> {
  const request = ++chatOpenRequest;
  const generation = getWorkspaceGeneration();
  const isCurrent = (): boolean => request === chatOpenRequest && generation === getWorkspaceGeneration();
  let agent: AgentListAllItem | null = null;
  try {
    await loadChatFeature();
    if (agentId) agent = await whimAPI.getAgent(agentId);
  } catch (error) {
    console.error('[chat] could not open a worker', error);
    if (isCurrent()) showStatus("whim couldn't open that worker. Check your connection and try again.", true);
    return;
  }
  if (!isCurrent()) return;
  if (agentId && !agent) {
    showStatus('That worker was deleted.', true);
    return;
  }
  // A browser shows one thing at a time, so save and close what is open first.
  if (canvasIsInline && !canvasView.classList.contains('hidden')) {
    if (!await documents.close() || !isCurrent()) return;
    hideInlineCanvas();
  }
  // It lies over the message box, and may offer to open this very chat.
  hideStatus();
  mainView.classList.add('hidden');
  chatView.classList.remove('hidden');

  mountChat(chatRoot, {
    agentId,
    agentPrompt: agent?.selectedText ?? '',
    agentStatus: agent?.status ?? 'new',
    agentSource: agent?.source,
    spaceId: agent?.spaceId,
    sandboxed: agent?.sandboxed ?? false,
    yolo: agent?.yoloMode ?? false,
    onClose: closeAgentChat,
    onOpenCli: openAgentInCli,
    onOpenCanvas: agent && documentTarget(agent.spaceId) ? openWorkerCanvas : undefined,
  });
}

/** Open the document a worker belongs to: a space, one of its pages, a skill or a file. */
function openWorkerCanvas(id: string): void {
  const target = documentTarget(id);
  if (target?.kind === 'space') openSpace(target.id);
  else if (target) openDocument(target);
}

function closeAgentChat(): void {
  ++chatOpenRequest;
  unmountChat();
  chatView.classList.add('hidden');
  mainView.classList.remove('hidden');
  descInput.focus();
  void loadTab();
}

if (isMainWindow) whimAPI.onOpenAgentChatInPanel(({ agentId }) => void openAgentChat(agentId));

// ── Agent Presence Management ──────────────────────────
/** The open document, if workers can be started from its text. */
function canvasAgentSpaceId(): string | null {
  const doc = documents.current();
  return doc && owningSpaceId(doc.target) ? doc.id : null;
}

const canvasAgentPresence = new Map<string, CanvasPresence>();
const canvasAgentUserMap = new Map<string, CanvasUser>();
// Agents anchored to a comment thread — presence handles their busy state,
// so the text-decoration system should skip them.
const commentThreadAgents = new Set<string>();
const commentThreadByAgent = new Map<string, string>();
const canvasAgentRawStatus = new Map<string, string>();
const canvasThreadAgentStatuses = new Map<string, CanvasThreadAgentStatus>();
const canvasAgentInteractions = new Map<string, CanvasAgentInteraction>();

const AGENT_PRESENCE_COLORS = [
  '#6366f1', // indigo
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#f97316', // orange
  '#14b8a6', // teal
  '#06b6d4', // cyan
  '#84cc16', // lime
  '#f43f5e', // rose
];

function agentColor(handle: string): string {
  let hash = 0;
  for (let i = 0; i < handle.length; i++) hash = ((hash << 5) - hash + handle.charCodeAt(i)) | 0;
  return AGENT_PRESENCE_COLORS[Math.abs(hash) % AGENT_PRESENCE_COLORS.length];
}

/** Map a raw agent status to a short label shown next to the presence cursor. */
function presenceStatusLabel(status: string): string {
  switch (status) {
    case 'running':          return 'Working…';
    case 'idle':             return 'Idle';
    case 'waiting-approval': return 'Needs you';
    case 'completed':        return 'Done';
    case 'failed':           return 'Failed';
    case 'cancelled':        return 'Cancelled';
    default:                 return status;
  }
}

/** Patch the status field on an active agent's presence and resync. */
function updateAgentPresenceStatus(agentId: string, status: string): void {
  const entry = canvasAgentPresence.get(agentId);
  if (!entry) return;
  const label = presenceStatusLabel(status);
  if (entry.status === label) return;
  canvasAgentPresence.set(agentId, { ...entry, status: label });
  syncCanvasPresence();
}

function syncCanvasPresence(): void {
  updateCanvasPresence(Array.from(canvasAgentPresence.values()));
  updateCanvasAgentUsers(Array.from(canvasAgentUserMap.values()));
}

function hasPendingCanvasInteraction(agentId: string): boolean {
  for (const interaction of canvasAgentInteractions.values()) {
    if (interaction.agentId === agentId && !interaction.responded) return true;
  }
  return false;
}

function threadStatusForAgent(agentId: string, status: string): CanvasThreadAgentStatus['status'] {
  if (status === 'failed' || status === 'cancelled') return 'failed';
  if (status === 'completed') return 'completed';
  if (status === 'waiting-approval' || hasPendingCanvasInteraction(agentId)) return 'waiting';
  return canvasAgentPresence.has(agentId) ? 'active' : 'starting';
}

function threadStatusLabel(status: CanvasThreadAgentStatus['status'], summary = ''): string {
  switch (status) {
    case 'starting': return 'Starting…';
    case 'active': return 'Working on this comment';
    case 'waiting': return 'Needs you';
    case 'completed': return 'Done';
    case 'failed': return workerSummary({ status, summary }) || 'Failed';
  }
}

function syncCanvasAgentThreadStatuses(): void {
  updateCanvasAgentThreadStatuses(Array.from(canvasThreadAgentStatuses.values()));
  updateCanvasAgentInteractions(Array.from(canvasAgentInteractions.values()));
}

/** Drop all in-memory comment-thread agent state. Used when switching canvases
 *  and as the first step of rehydration so a fresh canvas never inherits the
 *  previously-open document's agents. Pure data reset — callers sync as needed. */
function resetCanvasAgentMaps(): void {
  canvasAgentPresence.clear();
  canvasAgentUserMap.clear();
  commentThreadAgents.clear();
  commentThreadByAgent.clear();
  canvasAgentRawStatus.clear();
  canvasThreadAgentStatuses.clear();
  canvasAgentInteractions.clear();
}

/**
 * Rebuild the canvas's live agent state from the main process so a (re)mounted
 * canvas shows its comment-thread agents as still alive — after in-app
 * navigation, opening a pop-out window, or an app restart. The main-process
 * snapshot is authoritative: it overlays the live registry on persisted
 * sessions, so cloud agents that survived a restart appear active while local
 * agents whose process is gone appear failed ("needs redeploy").
 */
async function rehydrateCanvasAgents(spaceId: string): Promise<void> {
  let snapshot: CanvasAgentStateSnapshot[];
  try {
    snapshot = await whimAPI.getCanvasAgentState(spaceId);
  } catch {
    return;
  }
  // Bail if the user navigated to a different canvas while we were fetching.
  if (canvasAgentSpaceId() !== spaceId) return;

  resetCanvasAgentMaps();

  for (const agent of snapshot) {
    const { agentId, threadId, personaHandle, status, summary } = agent;
    commentThreadAgents.add(agentId);
    commentThreadByAgent.set(agentId, threadId);
    canvasAgentRawStatus.set(
      agentId,
      status === 'waiting' ? 'waiting-approval' : status === 'failed' ? 'failed' : 'running',
    );

    canvasThreadAgentStatuses.set(threadId, {
      threadId,
      agentId,
      status,
      label: threadStatusLabel(status, summary),
    });

    // Show a live presence cursor only for agents that are still alive.
    if (status === 'starting' || status === 'active' || status === 'waiting') {
      canvasAgentPresence.set(agentId, {
        userId: agentId,
        color: agentColor(personaHandle),
        cursor: { threadId },
        status: presenceStatusLabel(status === 'waiting' ? 'waiting-approval' : 'running'),
      });
      canvasAgentUserMap.set(agentId, { id: agentId, username: personaHandle });
    }

    for (const interaction of agent.pendingInteractions) {
      canvasAgentInteractions.set(
        canvasInteractionKey(interaction.kind, interaction.requestId),
        interaction as CanvasAgentInteraction,
      );
    }
  }

  syncCanvasPresence();
  syncCanvasAgentThreadStatuses();
}

function updateCommentThreadAgentStatus(
  agentId: string, rawStatus?: string, explicitThreadId?: string | null, summary?: string,
): void {
  const threadId = explicitThreadId ?? commentThreadByAgent.get(agentId);
  if (!threadId) return;
  commentThreadAgents.add(agentId);
  commentThreadByAgent.set(agentId, threadId);
  if (rawStatus) canvasAgentRawStatus.set(agentId, rawStatus);
  const status = threadStatusForAgent(agentId, canvasAgentRawStatus.get(agentId) ?? 'running');
  canvasThreadAgentStatuses.set(threadId, {
    threadId,
    agentId,
    status,
    label: threadStatusLabel(status, summary),
  });
  syncCanvasAgentThreadStatuses();
}

function clearCommentThreadAgent(agentId: string): void {
  const threadId = commentThreadByAgent.get(agentId);
  if (threadId) {
    const existing = canvasThreadAgentStatuses.get(threadId);
    if (existing?.agentId === agentId) canvasThreadAgentStatuses.delete(threadId);
  }
  commentThreadAgents.delete(agentId);
  commentThreadByAgent.delete(agentId);
  canvasAgentRawStatus.delete(agentId);
  for (const [key, interaction] of canvasAgentInteractions.entries()) {
    if (interaction.agentId === agentId) canvasAgentInteractions.delete(key);
  }
  syncCanvasAgentThreadStatuses();
}

function canvasInteractionKey(kind: CanvasAgentInteraction['kind'], requestId: string): string {
  return `${kind}:${requestId}`;
}

function shouldTrackCanvasInteraction(agentId: string, spaceId?: string, threadId?: string | null): boolean {
  const activeSpaceId = canvasAgentSpaceId();
  if (!activeSpaceId) return false;
  if (spaceId && spaceId !== activeSpaceId) return false;
  return !!threadId || commentThreadByAgent.has(agentId);
}

function upsertCanvasAgentInteraction(interaction: CanvasAgentInteraction, threadId?: string | null): void {
  if (threadId) {
    commentThreadAgents.add(interaction.agentId);
    commentThreadByAgent.set(interaction.agentId, threadId);
  }
  canvasAgentInteractions.set(canvasInteractionKey(interaction.kind, interaction.requestId), interaction);
  updateCommentThreadAgentStatus(interaction.agentId, 'waiting-approval', threadId);
}

function markCanvasAgentInteractionResolved(
  kind: CanvasAgentInteraction['kind'],
  agentId: string,
  requestId: string,
  patch: Partial<CanvasAgentInteraction>,
): void {
  const key = canvasInteractionKey(kind, requestId);
  const existing = canvasAgentInteractions.get(key);
  if (existing) {
    canvasAgentInteractions.set(key, { ...existing, ...patch, responded: true } as CanvasAgentInteraction);
  }
  if (!hasPendingCanvasInteraction(agentId) && canvasAgentRawStatus.get(agentId) === 'waiting-approval') {
    canvasAgentRawStatus.set(agentId, 'running');
  }
  updateCommentThreadAgentStatus(agentId);
}

whimAPI.onAgentPresenceStarted((data) => {
  const activeSpaceId = canvasAgentSpaceId();
  if (!activeSpaceId || data.spaceId !== activeSpaceId) return;
  const cursor = data.threadId
    ? { threadId: data.threadId }
    : (data.anchor?.prefix || data.anchor?.suffix ? data.anchor : undefined);
  if (data.threadId) {
    commentThreadAgents.add(data.agentId);
    commentThreadByAgent.set(data.agentId, data.threadId);
  }
  canvasAgentPresence.set(data.agentId, {
    userId: data.agentId,
    color: agentColor(data.persona.handle),
    cursor,
    status: presenceStatusLabel('running'),
  });
  canvasAgentUserMap.set(data.agentId, {
    id: data.agentId,
    username: data.persona.handle,
  });
  syncCanvasPresence();
  if (data.threadId) updateCommentThreadAgentStatus(data.agentId, 'running', data.threadId);
});

whimAPI.onAgentPresenceEnded((data) => {
  canvasAgentPresence.delete(data.agentId);
  canvasAgentUserMap.delete(data.agentId);
  // The thread goes on saying why it failed. An answer speaks for itself.
  if (canvasAgentRawStatus.get(data.agentId) !== 'failed') clearCommentThreadAgent(data.agentId);
  syncCanvasPresence();
});

// ── Agent Activity Decorations ─────────────────────────
// Tracks active agents and decorates the text they were spawned on

interface AgentDecorationEntry {
  status: string;
  decorationText: string;
}

const agentDecorationMap = new Map<string, AgentDecorationEntry>();
let decorationFlashTimers: ReturnType<typeof setTimeout>[] = [];

const DECORATION_COLORS: Record<string, { bg: string; pulse?: boolean }> = {
  'running':          { bg: 'rgba(96, 165, 250, 0.15)', pulse: true },
  'waiting-approval': { bg: 'rgba(251, 191, 36, 0.18)', pulse: true },
  'completed':        { bg: 'rgba(74, 222, 128, 0.18)' },
  'failed':           { bg: 'rgba(248, 113, 113, 0.18)' },
};

const MIN_DECORATION_TEXT = 5;
const MAX_DECORATION_TEXT = 300;

/** Escape a string for use in a RegExp literal. */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Pick the best text to use for a decoration pattern.
 * Prefer quotedText (actual document text) over selectedText (may be prompt or full doc).
 */
function pickDecorationText(agent: { selectedText: string; quotedText?: string }): string {
  const quoted = agent.quotedText?.trim() ?? '';
  if (quoted.length >= MIN_DECORATION_TEXT && quoted.length <= MAX_DECORATION_TEXT) return quoted;
  const selected = agent.selectedText?.trim() ?? '';
  if (selected.length >= MIN_DECORATION_TEXT && selected.length <= MAX_DECORATION_TEXT) return selected;
  return '';
}

/** Rebuild CanvasDecoration[] from the tracking map and push to canvas. */
function syncCanvasDecorations(): void {
  if (!canvasAgentSpaceId()) return;

  const decorations: CanvasDecoration[] = [];
  for (const entry of agentDecorationMap.values()) {
    if (!entry.decorationText) continue;
    const colors = DECORATION_COLORS[entry.status];
    if (!colors) continue;
    try {
      decorations.push({
        pattern: new RegExp(escapeRegex(entry.decorationText)),
        backgroundColor: colors.bg,
        ...(colors.pulse ? { pulse: true } : {}),
      });
    } catch { /* invalid regex — skip */ }
  }
  updateCanvasDecorations(decorations);
}

/** Refresh agent decorations from the current canvas's agent list. */
async function refreshAgentDecorations(): Promise<void> {
  const activeSpaceId = canvasAgentSpaceId();
  if (!activeSpaceId) return;
  try {
    const agents = await whimAPI.listAgents(activeSpaceId);
    // Remove stale entries
    const activeIds = new Set(agents.map(({ agentId }) => agentId));
    for (const id of agentDecorationMap.keys()) {
      if (!activeIds.has(id)) agentDecorationMap.delete(id);
    }
    // Update/add entries for active agents
    for (const agent of agents) {
      // Comment-thread agents use presence for busy state — no text decoration
      if (commentThreadAgents.has(agent.agentId)) continue;
      const ended = agent.status === 'completed' || agent.status === 'failed';
      // Terminal states get a brief flash then removal
      if (ended && !agentDecorationMap.has(agent.agentId)) continue;
      agentDecorationMap.set(agent.agentId, { status: agent.status, decorationText: pickDecorationText(agent) });
    }
    syncCanvasDecorations();
  } catch { /* ignore — canvas may not be active */ }
}

function clearAgentDecorations(): void {
  agentDecorationMap.clear();
  for (const t of decorationFlashTimers) clearTimeout(t);
  decorationFlashTimers = [];
  updateCanvasDecorations([]);
}

// ── Global agent status/approval listeners ─────────────
whimAPI.onAgentStatusChanged((data) => {
  // Update presence status badge so collaborators see live agent state next
  // to the cursor in the document.
  const activeAgentSpaceId = canvasAgentSpaceId();
  if (!data.spaceId || data.spaceId === activeAgentSpaceId) {
    updateAgentPresenceStatus(data.agentId, data.status);
    updateCommentThreadAgentStatus(data.agentId, data.status, data.threadId, data.summary);
  }

  if (data.status === 'completed' || data.status === 'failed') forgetAppRemote(data.agentId);

  // Update agent activity decorations on canvas (skip comment-thread agents — presence handles those)
  if (canvasAgentSpaceId() && !commentThreadAgents.has(data.agentId)) {
    if (data.status === 'completed' || data.status === 'failed') {
      // Flash terminal color for 2s, then remove
      const existing = agentDecorationMap.get(data.agentId);
      if (existing) {
        agentDecorationMap.set(data.agentId, { ...existing, status: data.status });
        syncCanvasDecorations();
        const timer = setTimeout(() => {
          agentDecorationMap.delete(data.agentId);
          syncCanvasDecorations();
        }, 2000);
        decorationFlashTimers.push(timer);
      }
    } else {
      refreshAgentDecorations();
    }
  }
});

whimAPI.onAgentApprovalNeeded((data) => {
  // Approval transitions don't always emit `agent:status-changed`, so update
  // the presence badge directly so "Needs you" appears next to the cursor in
  // the canvas.
  updateAgentPresenceStatus(data.agentId, 'waiting-approval');
  if (shouldTrackCanvasInteraction(data.agentId, data.spaceId, data.threadId)) {
    upsertCanvasAgentInteraction({
      kind: 'approval',
      agentId: data.agentId,
      requestId: data.requestId,
      permissionKind: data.permissionKind || 'permission',
      intention: data.intention,
      path: data.path,
      detail: data.detail,
    }, data.threadId);
  }

  // Update decoration to waiting-approval color (skip comment-thread agents)
  if (canvasAgentSpaceId() && !commentThreadAgents.has(data.agentId)) {
    refreshAgentDecorations();
  }
});

whimAPI.onAgentApprovalResolved((data) => {
  markCanvasAgentInteractionResolved('approval', data.agentId, data.requestId, { approved: data.approved });
});

whimAPI.onAgentUserInputRequested((data) => {
  if (!shouldTrackCanvasInteraction(data.agentId, data.spaceId, data.threadId)) return;
  upsertCanvasAgentInteraction({
    kind: 'user_input',
    agentId: data.agentId,
    requestId: data.requestId,
    question: data.question,
    choices: data.choices,
    allowFreeform: data.allowFreeform,
  }, data.threadId);
});

whimAPI.onAgentUserInputResolved((data) => {
  markCanvasAgentInteractionResolved('user_input', data.agentId, data.requestId, {
    answer: data.answer,
    wasFreeform: data.wasFreeform,
  });
});

whimAPI.onAgentElicitationRequested((data) => {
  if (!shouldTrackCanvasInteraction(data.agentId, data.spaceId, data.threadId)) return;
  upsertCanvasAgentInteraction({
    kind: 'elicitation',
    agentId: data.agentId,
    requestId: data.requestId,
    message: data.message,
    requestedSchema: data.requestedSchema,
    mode: data.mode,
    url: data.url,
    elicitationSource: data.elicitationSource,
  }, data.threadId);
});

whimAPI.onAgentElicitationResolved((data) => {
  markCanvasAgentInteractionResolved('elicitation', data.agentId, data.requestId, {
    action: data.action,
    content: data.content,
  });
});

whimAPI.onAgentRemoteChanged((data) => {
  if (data.enabled && data.url && !appRemoteUrl) {
    // Offer this link for the whole workspace too, as there is none yet.
    appRemoteUrl = data.url;
    appRemoteAgentId = data.agentId;
    refreshAppRemoteOverlay();
  } else if (!data.enabled || !data.url) {
    forgetAppRemote(data.agentId);
  }
});

whimAPI.onAgentSandboxBlocked((data) => {
  if (shouldTrackCanvasInteraction(data.agentId, data.spaceId, data.threadId)) {
    upsertCanvasAgentInteraction({
      kind: 'sandbox_block',
      agentId: data.agentId,
      requestId: data.requestId,
      blockKind: data.kind,
      target: data.target,
      intention: data.intention,
      allowedDecisions: data.allowedDecisions,
      personaHandle: data.personaHandle,
    }, data.threadId);
  }
});

whimAPI.onAgentSandboxResolved((data) => {
  markCanvasAgentInteractionResolved('sandbox_block', data.agentId, data.requestId, { decision: data.decision });
});

// ── Closing and leaving ─────────────────────────────────
/** Save everything that isn't saved yet. Rejects with what is in the way. */
async function flushLocalDrafts(): Promise<void> {
  if (!await voice.finish()) {
    throw new Error("whim couldn't turn your recording into text yet. Retry it or discard it, then close whim.");
  }
  if (captureFlight) await captureFlight;
  const { searchMode } = spaceStore.getState();
  const draft = searchMode ? setAsideDraft : descInput.value;
  if (isMainWindow && draft.trim()) {
    // A draft is saved as text, never executed as an agent/skill during quit.
    const generation = getWorkspaceGeneration();
    const space = unlessFailed(await whimAPI.create({ body: draft }), "whim couldn't save what you were writing. Copy your text to keep it.");
    if (generation !== getWorkspaceGeneration()) throw new Error('The workspace changed while whim was saving. Try again.');
    spaceStore.upsertSpace(space);
    if (searchMode) setAsideDraft = '';
    else clearCaptureText(draft);
  }
  await settingsLoading;
  settingsController?.commitFocused();
  await settingWrites.flush();
  settingsController?.assertClean();
  await saveOrThrow(finishCanvas);
  await readNewSpace(getCanvasContent());
}

installSaveLifecycle(whimAPI, flushLocalDrafts, message => showStatus(message, true), locked => { document.body.inert = locked; });

window.addEventListener('beforeunload', (event) => {
  const writing = descInput.value.trim() !== '' && !spaceStore.getState().searchMode || setAsideDraft.trim() !== '';
  const speaking = voice.state() !== 'idle';
  if (!canvasDirty && !captureFlight && !writing && !speaking && !settingsController?.hasEdits()) return;
  event.preventDefault();
  event.returnValue = '';
  // Browsers cannot await asynchronous work during unload. Keep the standard
  // leave-page guard; explicit in-app navigation uses the durable handshake.
});

// ── Keys ────────────────────────────────────────────────
/** Close the topmost thing. The window itself is what is left when nothing else is open. */
function closeTopmost(): void {
  if (voice.state() === 'starting' || voice.state() === 'recording') voice.stop();
  else if (appRemoteOverlayEl) hideAppRemoteOverlay();
  else if (isSettingsMode) closeSettings();
  else if (!canvasView.classList.contains('hidden')) {
    if (!closeCanvasPanels()) void closeCanvas();
  } else if (isChatOpen()) closeAgentChat();
  else if (spaceStore.getState().searchMode) {
    exitSearchMode();
    descInput.focus();
  } else slideOut();
}

/** A key that belongs to the control it was pressed on, such as a field or a dialog. */
function belongsToControl(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target !== descInput
    && (target.isContentEditable || !!target.closest('input, textarea, select, pre, dialog, [role="dialog"]'));
}

document.addEventListener('keydown', (e) => {
  // A menu, popover or editor that handled the key has said so.
  if (e.defaultPrevented || e.isComposing) return;
  // The tour has its own key handling (and Esc must not hide the pane there —
  // the whole point is teaching the global shortcut).
  if (tourActive) return;
  if (matchesHotkey(e, 'close')) {
    e.preventDefault();
    if (!e.repeat) closeTopmost();
    return;
  }
  if (voice.state() === 'recording' && (matchesHotkey(e, 'stopRecording') || e.key === 'Enter')) {
    e.preventDefault();
    if (!e.repeat) voice.stop();
    return;
  }
  if (!isMainWindow) return;
  // Cycle workspace profiles (main window only — popouts close on switch).
  if (matchesHotkey(e, 'switchProfile')) {
    e.preventDefault();
    cycleProfile();
    return;
  }
  if (mainView.classList.contains('hidden') || belongsToControl(e.target)) return;

  const row = focusedRow(listEl);
  if (row && matchesHotkey(e, 'navigateDown')) {
    e.preventDefault();
    focusNextRow(listEl, 1);
  } else if (row && matchesHotkey(e, 'navigateUp')) {
    e.preventDefault();
    if (focusNextRow(listEl, -1)) return;
    if (currentTab() === 'closed') focusActiveFilter();
    else descInput.focus();
  } else if (matchesHotkey(e, 'popOutWindow')) {
    const id = (row ?? listEl.querySelector<HTMLElement>('[data-row]'))?.dataset;
    const agent = id?.agentId ? agentStore.getAgent(id.agentId) : undefined;
    const target = id?.id ? documentTarget(id.id, spaceStore.getSpace(id.id)?.description)
      : id?.skillId ? { kind: 'skill' as const, id: id.skillId, title: skillStore.getSkill(id.skillId)?.name ?? '' }
      : agent ? documentTarget(agent.spaceId, agent.spaceTitle ?? '') : null;
    if (!target) return;
    e.preventDefault();
    openDocument(target, true);
  } else if (row && document.activeElement?.matches('[data-row-open]') && matchesHotkey(e, 'openSubmit')) {
    // Enter already does this on its own; another shortcut has to be passed on.
    e.preventDefault();
    if (!e.repeat) (document.activeElement as HTMLElement).click();
  }
});

// ── Showing and hiding the pane ─────────────────────────
whimAPI.onWindowShown((data) => {
  // Quick-start tour owns the window while it runs: don't reset the (hidden)
  // main view, just slide back in and credit whatever the user just did.
  if (tourActive) {
    slideIn(data.side);
    noteTourShow(data.source);
    return;
  }

  if (isChatOpen()) {
    chatView.querySelector<HTMLElement>('textarea')?.focus();
  } else {
    if (spaceStore.getState().searchMode) exitSearchMode();
    // Text in the box was meant for the tab it was written on.
    if (!descInput.value.trim()) setFilter('open');
    returnToFirstPages();
    descInput.focus();
    descInput.setSelectionRange(descInput.value.length, descInput.value.length);
  }
  void refreshGitSync();
  slideIn(data.side);
  void refreshVisibleCollections();
});

whimAPI.onWindowToggle((data) => {
  // Always hide the window immediately — Escape handles sub-view navigation
  if (tourActive) noteTourHide(data?.source);
  slideOut();
});

/** The pane was clicked away from. Losing sight of these would lose work or context. */
function shouldStayOpen(): boolean {
  return tourActive || isHelpOpen() || isChatOpen() || !!appRemoteOverlayEl
    || voice.state() !== 'idle'
    || descInput.value.trim() !== ''
    || document.querySelector('dialog[open], #schedule-picker-overlay, .due-editor') !== null;
}

whimAPI.onRequestHide(() => {
  if (shouldStayOpen()) whimAPI.keepWindowOpen();
  else slideOut();
});

// ── Quick start tour (hotkey + tray coach, runs before setup) ──
/**
 * A fresh install drops the user into a side pane with no indication that it
 * hides, how to bring it back, or that a tray icon exists. This short tour runs
 * *before* the setup view and has the user actually perform both actions, so the
 * muscle memory is there before they ever lose the window.
 */
type TourStep = 'hotkey' | 'tray';

let tourActive = false;
let tourStep: TourStep = 'hotkey';
let tourReturnTo: 'welcome' | 'main' = 'welcome';
let tourToggleRegistered = true;
/** Set while the next key press becomes the shortcut. Calling it stops that. */
let stopTourRecording: (() => void) | null = null;
let tourAdvanceTimer: number | null = null;
const tourDone = { hide: false, show: false, trayHide: false, trayClick: false };

const isMacTray = navigator.platform.toLowerCase().includes('mac');

function toggleAccelerator(): string {
  return currentHotkeys.toggleWindow || DEFAULT_HOTKEYS.toggleWindow;
}

function formattedToggleAccelerator(): string {
  return formatAccelerator(toggleAccelerator(), hotkeyPlatform);
}

/** Fill in every shortcut on the page: fixed ones from `data-keys`, and the current one for a `data-hotkey`. */
function syncHotkeyLabels(): void {
  for (const place of document.querySelectorAll<HTMLElement>('.keys')) {
    const { keys, hotkey } = place.dataset;
    const accelerator = keys ?? currentHotkeys[hotkey!] ?? '';
    place.replaceChildren(...accelerator.split('+').filter(Boolean)
      .map(key => textElement('kbd', '', formatAccelerator(key.trim(), hotkeyPlatform))));
  }
  const label = formattedToggleAccelerator();
  if (!stopTourRecording) tourHotkeyChip.textContent = label;
  tourTrayKeys.textContent = label;
}

function setTourHint(message: string, warn = false): void {
  tourHotkeyHint.textContent = message;
  tourHotkeyHint.classList.toggle('warn', warn);
}

const TOUR_DEFAULT_HINT = 'Would you like another shortcut? Click it and press the keys you want.';

function markCheck(el: HTMLElement, done: boolean, active: boolean): void {
  el.classList.toggle('done', done);
  el.classList.toggle('active', !done && active);
}

function renderTour(): void {
  const onHotkey = tourStep === 'hotkey';
  tourStepHotkey.classList.toggle('hidden', !onHotkey);
  tourStepTray.classList.toggle('hidden', onHotkey);

  tourProgress.querySelectorAll('[data-tour-dot]').forEach(dot => {
    const key = (dot as HTMLElement).dataset.tourDot;
    dot.classList.toggle('active', key === tourStep);
    dot.classList.toggle('done', key === 'hotkey' && !onHotkey);
  });
  tourProgress.setAttribute('aria-valuenow', onHotkey ? '1' : '2');

  markCheck(tourCheckHide, tourDone.hide, true);
  markCheck(tourCheckShow, tourDone.show, tourDone.hide);
  markCheck(tourCheckTrayHide, tourDone.trayHide, true);
  markCheck(tourCheckTrayClick, tourDone.trayClick, tourDone.trayHide);

  // Without a working global shortcut the user can't hide the pane themselves,
  // so offer a button that does it for them (the tray lesson still lands).
  tourTrayHideFallback.classList.toggle('hidden', tourToggleRegistered || tourDone.trayHide);
  tourHotkeyReset.classList.toggle('hidden', toggleAccelerator() === DEFAULT_HOTKEYS.toggleWindow);

  syncHotkeyLabels();
}

function tourGoToStep(step: TourStep): void {
  stopTourRecording?.();
  tourStep = step;
  if (tourAdvanceTimer !== null) {
    window.clearTimeout(tourAdvanceTimer);
    tourAdvanceTimer = null;
  }
  renderTour();
}

/** Credit a hide that the user performed themselves. */
function noteTourHide(source: string | undefined): void {
  if (!tourActive) return;
  if (tourStep === 'hotkey') {
    // Older/stale preload bundles may omit the source metadata even though
    // the global shortcut successfully toggled the window. Blur hides use a
    // separate event, so any non-tray toggle here is safe to count.
    if (source === 'tray' || source === 'startup') return;
    tourDone.hide = true;
  } else {
    tourDone.trayHide = true;
  }
  renderTour();
}

/** Credit a show, but only when it came from the mechanism we're teaching. */
function noteTourShow(source: string | undefined): void {
  if (!tourActive) return;
  if (tourStep === 'hotkey') {
    if (source === 'hotkey') {
      // Showing via the hotkey means they pressed it — credit the hide too, in
      // case the pane was already hidden (e.g. a blur) when the tour began.
      tourDone.hide = true;
      tourDone.show = true;
    } else if (source === 'tray') {
      // They discovered the tray early — bank it for step 2.
      tourDone.trayHide = true;
      tourDone.trayClick = true;
    } else if (source !== 'startup' && tourDone.hide) {
      // A missing/legacy source still proves the second half of the cycle
      // when this renderer already observed the corresponding toggle hide.
      tourDone.show = true;
    }
  } else if (tourStep === 'tray') {
    if (source === 'tray') {
      tourDone.trayHide = true;
      tourDone.trayClick = true;
    } else if (source === 'hotkey') {
      setTourHint(TOUR_DEFAULT_HINT);
    }
  }
  renderTour();

  if (tourStep === 'hotkey' && tourDone.hide && tourDone.show && tourAdvanceTimer === null) {
    tourAdvanceTimer = window.setTimeout(() => {
      tourAdvanceTimer = null;
      if (tourActive && tourStep === 'hotkey') tourGoToStep('tray');
    }, 1100);
  }
}

/** Record a replacement accelerator for the global toggle, inline in the tour. */
function startTourHotkeyRecording(): void {
  if (stopTourRecording) return;
  tourHotkeyChip.classList.add('recording');
  tourHotkeyChip.textContent = 'Press shortcut…';
  setTourHint('Hold your modifiers and press a key. Esc cancels.');

  const stop = (): void => {
    stopTourRecording = null;
    tourHotkeyChip.classList.remove('recording');
    document.removeEventListener('keydown', handler, true);
  };
  stopTourRecording = stop;

  const handler = async (e: KeyboardEvent): Promise<void> => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    if (e.key === 'Escape') {
      stop();
      setTourHint(TOUR_DEFAULT_HINT);
      renderTour();
      return;
    }

    const accel = keyboardEventToAccelerator(e, hotkeyPlatform);
    if (!accel) {
      const modifiers = modifierEventToAccelerator(e, hotkeyPlatform);
      tourHotkeyChip.textContent = modifiers
        ? `${formatAccelerator(modifiers, hotkeyPlatform)}…`
        : 'Press shortcut…';
      return;
    }

    const conflict = conflictingHotkey(currentHotkeys, accel, 'toggleWindow', hotkeyPlatform);
    if (conflict) {
      setTourHint(`“${conflict}” already uses that shortcut. Try another one.`, true);
      return;
    }

    stop();
    const result = await whimAPI.setHotkey('toggleWindow', accel).catch((error: unknown) => ({ error }));
    if ('error' in result) {
      setTourHint(describeError(result.error, { fallback: "whim couldn't use that shortcut. Try another one." }), true);
      renderTour();
      return;
    }
    currentHotkeys.toggleWindow = accel;
    tourToggleRegistered = true;
    setTourHint(`Shortcut set to ${formatAccelerator(accel, hotkeyPlatform)}. Give it a try.`);
    renderTour();
  };

  document.addEventListener('keydown', handler, true);
}

async function showTourView(returnTo: 'welcome' | 'main' = 'welcome'): Promise<void> {
  if (!isMainWindow) return;
  if (isChatOpen()) closeAgentChat();
  tourActive = true;
  void refreshVisibleCollections();
  tourReturnTo = returnTo;
  tourStep = 'hotkey';
  tourDone.hide = false;
  tourDone.show = false;
  tourDone.trayHide = false;
  tourDone.trayClick = false;

  mainView.classList.add('hidden');
  welcomeView.classList.add('hidden');
  tourView.classList.remove('hidden');

  // Platform wording: menu bar (top-right) on macOS, system tray (bottom-right)
  // everywhere else — where Windows may also tuck it behind the "^" overflow.
  tourView.classList.toggle('tray-bottom', !isMacTray);
  tourTrayTitle.textContent = isMacTray
    ? 'whim also lives in your menu bar'
    : 'whim also lives in your system tray';
  tourTrayText.textContent = isMacTray
    ? 'Forget the shortcut? Click the whim icon in the menu bar and the pane comes right back.'
    : 'Forget the shortcut? Click the whim icon in the system tray and the pane comes right back.';
  tourTrayArrow.textContent = isMacTray ? '↑' : '↓';
  tourTrayCaption.textContent = isMacTray
    ? 'Look for it at the top-right of your screen.'
    : 'Look for it near the clock. If it isn’t there, click “^” to see the hidden icons.';
  tourTrayNext.textContent = returnTo === 'welcome' ? 'Continue to setup' : 'Done';
  setTourHint(TOUR_DEFAULT_HINT);

  try {
    const status = await whimAPI.getToggleShortcutStatus();
    tourToggleRegistered = status.registered !== false;
    if (status.accelerator) currentHotkeys.toggleWindow = status.accelerator;
    if (!tourToggleRegistered) {
      setTourHint(
        `Another app already uses ${formattedToggleAccelerator()}. Click it to choose a different shortcut.`,
        true,
      );
    }
  } catch {
    tourToggleRegistered = true;
  }

  renderTour();
  tourHotkeyChip.focus();
}

function finishTour(): void {
  if (!tourActive) return;
  tourActive = false;
  stopTourRecording?.();
  if (tourAdvanceTimer !== null) {
    window.clearTimeout(tourAdvanceTimer);
    tourAdvanceTimer = null;
  }
  tourView.classList.add('hidden');
  // Setup goes on even when this can't be saved. The tour would only show once more.
  void whimAPI.setSetting('quick_start_completed', '1').catch(() => {});
  if (tourReturnTo === 'welcome') {
    showWelcomeView();
  } else {
    mainView.classList.remove('hidden');
    descInput.focus();
    // The tour suppressed the usual on-show refresh, so catch the list up.
    void refreshVisibleCollections();
    void refreshGitSync();
  }
}

tourHotkeyChip.addEventListener('click', startTourHotkeyRecording);

tourHotkeyReset.addEventListener('click', async () => {
  const result = await whimAPI.resetHotkeys('toggleWindow').catch((error: unknown) => ({ error }));
  if ('error' in result) {
    setTourHint(describeError(result.error, { fallback: "whim couldn't use that shortcut. Try another one." }), true);
    return;
  }
  currentHotkeys.toggleWindow = DEFAULT_HOTKEYS.toggleWindow;
  tourToggleRegistered = true;
  setTourHint(TOUR_DEFAULT_HINT);
  renderTour();
});

tourHotkeyNext.addEventListener('click', () => tourGoToStep('tray'));
tourHotkeySkip.addEventListener('click', () => tourGoToStep('tray'));
tourTrayHideFallback.addEventListener('click', () => {
  tourDone.trayHide = true;
  renderTour();
  slideOut();
});
for (const button of [tourTrayNext, tourTraySkip, tourSkipAll]) button.addEventListener('click', finishTour);

// ── Welcome / Onboarding ────────────────────────────────
const WELCOME_RETRY_MS = 2_000;
let welcomeWorkspaceSelected = false;
let welcomeSignedIn = false;
let welcomeModelsOffered = false;
let welcomeAccount: ReturnType<typeof mountGitHubAccount> | null = null;

function updateWelcomeStartBtn(): void {
  welcomeStartBtn.disabled = !(welcomeWorkspaceSelected && welcomeSignedIn && welcomeModelsOffered);
}

function showWelcomeWorkspace(path: string | null): void {
  welcomeWorkspaceSelected = !!path;
  welcomeWorkspaceHint.textContent = path || 'A folder where your spaces, skills and workers’ files will live.';
  welcomeWorkspaceHint.title = path || '';
  welcomeWorkspaceBtn.textContent = path ? 'Change…' : 'Choose folder…';
  welcomeWorkspaceCheck.classList.toggle('hidden', !path);
  welcomeStepWorkspace.classList.toggle('done', !!path);
  updateWelcomeStartBtn();
}

function showWelcomeView(): void {
  if (isChatOpen()) closeAgentChat();
  mainView.classList.add('hidden');
  welcomeView.classList.remove('hidden');
  welcomeSignedIn = false;
  welcomeSignInCheck.classList.add('hidden');
  welcomeStepSignIn.classList.remove('done');
  waitForModels('Waiting for sign-in…');
  showWelcomeWorkspace(currentWorkspacePath);

  // Copilot runs inside whim, so the only setup it needs is a GitHub account.
  // Models load once the account is known.
  welcomeAccount ??= mountGitHubAccount(whimAPI, {
    status: document.getElementById('welcome-signin-status') as HTMLElement,
    signIn: document.getElementById('welcome-signin-btn') as HTMLButtonElement,
    useCode: document.getElementById('welcome-signin-code-btn') as HTMLButtonElement,
    cancel: document.getElementById('welcome-signin-cancel') as HTMLButtonElement,
    code: document.getElementById('welcome-signin-code') as HTMLElement,
    codeValue: document.getElementById('welcome-signin-code-value') as HTMLElement,
    copyCode: document.getElementById('welcome-signin-code-copy') as HTMLButtonElement,
  }, onWelcomeAuthState);
  void loadWelcomeAccount();
}

/** Main refuses commands while it changes workspace, and leaving one is what can bring the user here. */
async function loadWelcomeAccount(): Promise<void> {
  while (!welcomeView.classList.contains('hidden')) {
    try {
      await welcomeAccount!.refresh();
      return;
    } catch (error) {
      console.error('[welcome] could not read the GitHub account', error);
      await new Promise(resolve => setTimeout(resolve, WELCOME_RETRY_MS));
    }
  }
}

function onWelcomeAuthState(state: CopilotAuthState): void {
  const wasSignedIn = welcomeSignedIn;
  welcomeSignedIn = state.signedIn;
  welcomeSignInCheck.classList.toggle('hidden', !state.signedIn);
  welcomeStepSignIn.classList.toggle('done', state.signedIn);
  if (state.signedIn && !wasSignedIn) void loadWelcomeModels();
  else if (!state.signedIn) waitForModels('Waiting for sign-in…');
  updateWelcomeStartBtn();
}

const MODEL_RETRIES = 5;
/** Which load of the models is the latest, so that an older one can't replace what it shows. */
let welcomeModelLoad = 0;

function modelOption(label: string, id = ''): HTMLOptionElement {
  const item = document.createElement('option');
  item.value = id;
  item.textContent = label;
  return item;
}

/** Show a single line that says what the list of models is waiting for. Ends any load. */
function waitForModels(reason: string): void {
  welcomeModelLoad++;
  welcomeModelsOffered = false;
  welcomeModelSelect.replaceChildren(modelOption(reason));
  welcomeModelHint.textContent = WELCOME_MODEL_HINT;
  welcomeModelHint.style.color = '';
  welcomeModelCheck.classList.add('hidden');
  welcomeStepModel.classList.remove('done');
}

/** Let the user choose. Without a list they can still go on: no model means the account's default. */
function offerModels(models: Array<{ id: string; name?: string }>, saved: string | null, problem?: unknown): void {
  const listed = models.length > 0;
  // A model chosen earlier isn't lost because the list is.
  const choices: typeof models = listed || !saved ? models : [{ id: saved }];
  welcomeModelSelect.replaceChildren(modelOption('Default model'), ...choices.map(({ id, name }) => modelOption(name || id, id)));
  welcomeModelSelect.value = (choices.find(({ id }) => id === saved) ?? choices[0])?.id ?? '';
  welcomeModelHint.textContent = listed ? WELCOME_MODEL_HINT : `${describeError(problem, {
    fallback: "whim couldn't load the list of models. Check your connection, and that this GitHub account has Copilot.",
  })} You can start now and choose a model later in Settings.`;
  welcomeModelHint.style.color = listed ? '' : 'var(--color-warning-text)';
  welcomeModelsOffered = true;
  welcomeModelCheck.classList.remove('hidden');
  welcomeStepModel.classList.add('done');
  updateWelcomeStartBtn();
}

async function loadWelcomeModels(): Promise<void> {
  waitForModels('Loading models…');
  const load = welcomeModelLoad;
  const isCurrent = (): boolean => load === welcomeModelLoad;
  let saved: string | null = null;
  let problem: unknown;
  const goOnWithout = (): void => { if (isCurrent()) offerModels([], saved, problem); };
  // A runtime that is slow to start may not have answered even once by then. Its list still appears later.
  const limit = setTimeout(goOnWithout, (MODEL_RETRIES + 1) * WELCOME_RETRY_MS);

  for (let attempt = 0; attempt <= MODEL_RETRIES && isCurrent(); attempt++) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, WELCOME_RETRY_MS));
    try {
      const [{ models, error }, stored] = await Promise.all([whimAPI.listModelsDetailed(), whimAPI.getSetting('model')]);
      saved = stored;
      problem = error;
      if (models.length === 0) continue;
      clearTimeout(limit);
      if (isCurrent()) offerModels(models, saved);
      return;
    } catch (cause) {
      console.error('[welcome] could not list models', cause);
      problem = cause;
    }
  }
  clearTimeout(limit);
  goOnWithout();
}

function hideWelcomeView(): void {
  welcomeView.classList.add('hidden');
  mainView.classList.remove('hidden');
  descInput.focus();
}

welcomeWorkspaceBtn.addEventListener('click', () => {
  attempt("whim couldn't open that folder. Choose another one.", async () => {
    const { selected, path } = await whimAPI.selectWorkspace();
    if (selected) showWelcomeWorkspace(path);
  });
});

welcomeStartBtn.addEventListener('click', () => {
  // Setup goes on even when this can't be saved. A message says so, and the default model works meanwhile.
  void whimAPI.setSetting('model', welcomeModelSelect.value).catch(() => {});
  hideWelcomeView();
  void refreshVisibleCollections();
  void loadSkillsSnapshot(whimAPI);
  void refreshGitSync();
  void maybeShowFirstRunHelp();
});

// ── Help / shortcuts overlay (first-run coach + on-demand) ──
const helpOverlay = element('help-overlay');
const helpGotItBtn = element<HTMLButtonElement>('help-got-it');
const helpReplayTourBtn = element<HTMLButtonElement>('help-replay-tour');
let leaveHelp: (() => void) | null = null;

function isHelpOpen(): boolean {
  return leaveHelp !== null;
}

function openHelp(): void {
  if (isHelpOpen()) return;
  const focused = document.activeElement as HTMLElement | null;
  // Keep the keyboard inside the dialog. Messages stay readable beside it.
  const behind = [...document.body.children, ...appEl.children]
    .filter((part): part is HTMLElement => part instanceof HTMLElement && !part.inert
      && part !== appEl && part !== helpOverlay && part.id !== 'status-bar');
  for (const part of behind) part.inert = true;
  leaveHelp = () => {
    leaveHelp = null;
    for (const part of behind) part.inert = false;
    if (focused?.isConnected && focused !== document.body) focused.focus();
    else descInput.focus();
  };
  helpOverlay.classList.remove('hidden');
  element('help-body').scrollTop = 0;
  helpGotItBtn.focus();
}

function closeHelp(): void {
  helpOverlay.classList.add('hidden');
  leaveHelp?.();
  void whimAPI.setSetting('onboarding_tips_seen', '1').catch(() => {});
}

element('help-btn').addEventListener('click', openHelp);
for (const button of [element('help-close'), helpGotItBtn, helpOverlay.querySelector<HTMLElement>('[data-help-dismiss]')!]) {
  button.addEventListener('click', closeHelp);
}
// The tour teaches how to hide and show the pane, which only the pane can do.
if (!isMainWindow || isWebRemote()) helpReplayTourBtn.remove();
helpReplayTourBtn.addEventListener('click', () => {
  closeHelp();
  void showTourView(welcomeView.classList.contains('hidden') ? 'main' : 'welcome');
});

// `?` opens help (unless typing); Esc closes it before other Esc handlers run.
document.addEventListener('keydown', (e) => {
  if (isHelpOpen()) {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      closeHelp();
    }
    return;
  }
  if (e.key !== '?' || tourActive || document.querySelector('dialog[open]')) return;
  const target = e.target as HTMLElement | null;
  if (target?.isContentEditable || target?.matches('input, textarea, select')) return;
  e.preventDefault();
  openHelp();
}, true);

// Show the coach once, right after a brand-new user finishes setup.
async function maybeShowFirstRunHelp(): Promise<void> {
  const seen = await whimAPI.getSetting('onboarding_tips_seen');
  if (!seen) openHelp();
}

// ── Start ───────────────────────────────────────────────
installIpcBridge(whimAPI, {
  isListVisible: () => isMainWindow && !document.hidden
    && !tourActive
    && (windowVisualState === 'visible' || windowVisualState === 'sliding-in'),
});
void loadThemeSetting();

if (isMainWindow) startMainWindow();
if (isCanvasMode) startCanvasWindow();
if (isSettingsMode) startSettingsWindow();

function startMainWindow(): void {
  refreshCaptureBox();
  for (const tab of tabs) tab.tabIndex = tab.dataset.filter === currentTab() ? 0 : -1;
  mountLists({
    spaceListHost: listEl,
    agentSummaryHost: agentSummaryEl,
    focusBannerHost: element('focus-banner'),
    lists: {
      spaces: {
        onOpen: openSpace,
        onToggleDone: toggleDone,
        onDelete: deleteSpace,
        onFocus: (id) => setFocus(spaceStore.getState().focusedSpaceId === id ? null : id),
        onSetDue: setDue,
        onOpenReport: openReport,
        onOpenWorker: openWorker,
      },
      workers: {
        onOpen: openWorker,
        onNew: () => void openAgentChat(),
        onApprove: approveWorker,
        onDelete: deleteWorker,
        onOpenCanvas: openWorkerCanvas,
        onToggleYolo: (id, enabled) => attempt("whim couldn't change that. Try again.", async () =>
          unlessFailed(await whimAPI.setAgentYolo(id, enabled), "whim couldn't change that. Try again.")),
        onDisableSandbox: (id) => attempt("whim couldn't turn off the sandbox. Try again.", async () => {
          unlessFailed(await whimAPI.disableSandbox(id), "whim couldn't turn off the sandbox. Try again.");
          await loadAgentsSnapshot(whimAPI, { invalidate: true });
        }),
        onToggleRemote: toggleWorkerRemote,
        onResolveSandboxBlock: (id, requestId, decision) => attempt("whim couldn't send your answer. Try again.", async () => {
          unlessFailed(await whimAPI.resolveSandboxBlock(id, requestId, decision), "whim couldn't send your answer. Try again.");
          agentStore.removePrompt(id, requestId);
        }),
        onEditSandbox: handle => whimAPI.openPersonaSandboxEditor(handle),
      },
      skills: {
        onOpen: openSkill,
        onNew: createNewSkill,
        onRun: runSkillNow,
        onSchedule: openSchedulePicker,
        onOpenResult: (spaceId) => openSpace(spaceId, true),
        onCreateSpace: (skillId) => attempt("whim couldn't make that space. Try again.", () => runSkill({ skillId, run: false, source: 'skill-card' })),
        onOpenFolder: (skillId) => attempt("whim couldn't open that folder.", async () =>
          unlessFailed(await whimAPI.openSkillFolder(skillId), "whim couldn't open that folder.")),
        onDelete: deleteSkill,
      },
      activity: { onOpen: openSpace, onRestore: restoreToSpaces },
    },
    focusBanner: { onOpen: openSpace, onDone: toggleDone, onClear: () => setFocus(null) },
  });
  descInput.focus();
  finishShellTiming();
  void openWorkspace();

  void whimAPI.getPinned().then(showPinned, () => {});
  void whimAPI.getAppRemoteStatus().then(showAppRemote, () => {});

  // A canvas can have changed titles, dates and workers.
  whimAPI.onCanvasWindowClosed(() => void refreshSpaceActivity(whimAPI));
}

/** Get ready to capture first, then load what there is. */
async function openWorkspace(): Promise<void> {
  const generation = getWorkspaceGeneration();
  const isCurrent = (): boolean => generation === getWorkspaceGeneration();
  const finishCaptureTiming = startTiming('startup.capture');
  try {
    const path = await whimAPI.getSetting('workspace_root');
    if (!isCurrent()) return;
    updateWorkspaceDisplay(path);
    if (!path) {
      // Brand-new install: teach the hotkey and the tray icon *before* the setup
      // form, so the user can never lose the window without knowing how to get
      // it back. Returning users (tour already done) go straight to setup.
      const quickStartDone = await whimAPI.getSetting('quick_start_completed');
      if (!isCurrent()) return;
      if (quickStartDone) showWelcomeView();
      else void showTourView('welcome');
      return;
    }
    const readiness = await waitForCaptureStorage(whimAPI, isCurrent);
    finishCaptureTiming(readiness === 'ready');
    if (readiness !== 'ready') return;
    // Capture is usable before collection hydration and optional services.
    await Promise.all([
      loadSpacesSnapshot(whimAPI), loadSkillsSnapshot(whimAPI), loadPersonasSnapshot(whimAPI), loadPromptsSnapshot(whimAPI),
      loadFocus(whimAPI, isCurrent).catch(error => console.error('[focus] could not load the focused space', error)),
      refreshGitSync(),
    ]);
  } catch (error) {
    // Never leave a page that renders nothing and says nothing.
    finishCaptureTiming(false);
    if (!isCurrent()) return;
    console.error('[boot] startup failed', error);
    showStatus(describeError(error, {
      fallback: "whim couldn't open your workspace. Your text is still here; try again shortly.",
    }), true);
  }
}

// Listen for theme changes broadcast from other windows
whimAPI.onCanvasThemeChanged((theme) => {
  const choice = normalizeChoice(theme);
  applyTheme(choice);
  settingsController?.syncThemeControl(choice);
});
// The editor has its own colours, also when the system switches by itself.
new MutationObserver(() => { if (documents.current()) setCanvasTheme(getResolvedTheme()); })
  .observe(document.body, { attributes: true, attributeFilter: ['class'] });

// Reload all data when workspace changes (select or clear)
whimAPI.onWorkspaceChanged((path) => {
  if (!isMainWindow) {
    // The workspace changed underneath this window's document or settings.
    window.close();
    return;
  }
  for (const stop of workerEvents.values()) stop();
  workerEvents.clear();
  clearTimeout(searchTimer);
  // The lists have left search already, so the box still holds what was searched for.
  if (descInput.classList.contains('search-mode')) setCaptureText(setAsideDraft);
  setAsideDraft = '';
  updateWorkspaceDisplay(path);
  updateGitSyncBar(null);
  // What is open belongs to the workspace that was just left.
  if (isChatOpen()) closeAgentChat();
  if (path) {
    const generation = getWorkspaceGeneration();
    void loadFocus(whimAPI, () => generation === getWorkspaceGeneration())
      .catch(error => console.error('[focus] could not load the focused space', error));
    void refreshGitSync();
    if (!welcomeView.classList.contains('hidden')) showWelcomeWorkspace(path);
  } else {
    showWelcomeView();
  }
});

// ── Canvas popout window mode ───────────────────────────
function startCanvasWindow(): void {
  // Hide everything except canvas view
  mainView.classList.add('hidden');
  updateCanvasControls();
  revealCanvasView();
  document.body.classList.add('canvas-window');

  // ── Always-on-top toggle ────────────────────────────────
  const showOnTop = (onTop: boolean): void => {
    const label = onTop ? "Don't keep on top" : 'Keep on top';
    canvasPinTopBtn.classList.toggle('active', onTop);
    canvasPinTopBtn.title = label;
    canvasPinTopBtn.setAttribute('aria-label', label);
    canvasPinTopBtn.setAttribute('aria-pressed', String(onTop));
  };
  const toggleOnTop = (): void => {
    const onTop = !canvasPinTopBtn.classList.contains('active');
    whimAPI.setCanvasAlwaysOnTop(onTop);
    showOnTop(onTop);
  };
  canvasPinTopBtn.addEventListener('click', toggleOnTop);
  void whimAPI.getCanvasAlwaysOnTop().then(showOnTop, () => {});

  // Canvas keyboard shortcuts — use capture phase so the editor can't swallow them
  window.addEventListener('keydown', (e) => {
    const run = matchesHotkey(e, 'canvasPinToTop') ? toggleOnTop : matchesHotkey(e, 'canvasNewPage') ? createPage : null;
    if (!run || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) run();
  }, true);

  // Load a target handed over by the main process.
  whimAPI.onLoadCanvasTarget(target => void openCanvasTarget(target));

  // Hide-on-close path: main intercepts the user's close click and asks
  // the renderer to flush unsaved edits before actually hiding. This keeps
  // the renderer warm so the next canvas-window:open is instant. Close the
  // document, so the next open starts from an empty window.
  whimAPI.onCanvasRequestHide(() => {
    void documents.close().then(closed => {
      if (!closed) return;
      canvasTitle.textContent = '';
      showCanvasMessage('');
      updateCanvasControls();
      whimAPI.canvasHideReady();
    });
  });
}

// ── Settings popout window mode ─────────────────────────
function startSettingsWindow(): void {
  // Hide everything except settings overlay
  mainView.classList.add('hidden');
  document.body.classList.add('settings-window');

  settingsOverlay.classList.remove('hidden');

  const settings = loadSettingsControls();
  settings.catch(error => showStatus(
    describeError(error, { fallback: "whim couldn't open Settings. Close this window and try again." }), true));

  // The window is hidden (not destroyed) on close, so without this its controls
  // would keep showing what was loaded the first time. Main sends it, with the
  // place to open, every time the window is shown.
  whimAPI.onSettingsRefresh(target => { void settings.then(controller => controller.refresh(target)).catch(() => {}); });
}

// ES modules and their static dependencies may finish after navigation events.
// Native target delivery waits until all shell subscriptions are installed.
whimAPI.rendererReady();

/** What the settings controls share with the rest of their window. */
export interface SettingsHost {
  settingsOverlay: HTMLDivElement;
  whimAPI: typeof whimAPI;
  closeSettings: typeof closeSettings;
  readonly currentWorkspacePath: string | null;
  updateWorkspaceDisplay: typeof updateWorkspaceDisplay;
  loadThemeSetting: typeof loadThemeSetting;
  readonly profilesState: ProfilesState | null;
  refreshProfiles: typeof refreshProfiles;
  readonly currentHotkeys: Record<string, string>;
  loadHotkeys: typeof loadHotkeys;
}

function settingsHost(): SettingsHost {
  return {
    settingsOverlay,
    whimAPI,
    closeSettings,
    get currentWorkspacePath() { return currentWorkspacePath; },
    updateWorkspaceDisplay,
    loadThemeSetting,
    get profilesState() { return profilesState; },
    refreshProfiles,
    get currentHotkeys() { return currentHotkeys; },
    loadHotkeys,
  };
}
