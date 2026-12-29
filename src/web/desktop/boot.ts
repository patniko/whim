/*
 * Boots the full whim interface inside a browser.
 *
 * The interface reads `window.whimAPI` and nothing else, so serving it over
 * the web needs no fork of it — only this: sign in, put a bridge on the window
 * that talks to the server, and load the very same bundle the desktop runs.
 *
 * Load order is the whole trick. `app.js` runs on evaluation and immediately
 * starts calling the API, so it is injected from here rather than referenced
 * in the HTML — it must not execute until the bridge exists.
 */
import { createWhimAPI } from '../../shared/whim-api';
import { WebRemoteClient, WebRemoteError } from '../lib/client';
import { reloadWhenSafe, WORKSPACE_CHANGED } from '../lib/reload';
import { desktopControlStyles } from './desktop-controls';
import { createWebTransport } from './transport';

declare const __WHIM_DESKTOP_ENTRY__: string;

/** How often to look for whim while it can't be reached. */
const RETRY_MS = 5_000;
/** How long the interface waits for events. Without them it still works, it just doesn't follow changes. */
const CONNECT_LIMIT_MS = 3_000;

async function boot(): Promise<void> {
  const client = new WebRemoteClient();
  await signIn(client);

  const { transport, dispatch } = createWebTransport(client);
  (window as any).whimAPI = createWhimAPI(transport);
  (window as any).__platform = transport.platform;
  // Lets the renderer distinguish "a poll costs nothing" from "a poll is an
  // authenticated round trip against a rate limit". See renderer/transport-mode.ts.
  (window as any).__whimTransport = 'web';

  const style = document.createElement('style');
  style.textContent = desktopControlStyles();
  document.head.append(style);

  await followEvents(client, dispatch);
  await loadRenderer();
  if ('serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready)
      .then(registration => registration.active?.postMessage({
        type: 'cache-desktop-shell', entry: __WHIM_DESKTOP_ENTRY__,
      }))
      .catch(() => { console.warn('[web] Offline shell registration failed'); });
  }
}

/** Resolves once events arrive, so nothing that happens while the interface loads its data is missed. */
function followEvents(client: WebRemoteClient, dispatch: ReturnType<typeof createWebTransport>['dispatch']): Promise<void> {
  return new Promise((resolve) => {
    let loaded = false;
    let otherWorkspace = false;
    client.connect({
      onEvent: (event) => {
        // This page belongs to one workspace. The answer says whether whim still shows it.
        if (event.channel === 'workspace:changed') client.checkSession().catch(() => { /* asked again when whim is back */ });
        else if (!otherWorkspace) dispatch(event);
      },
      onOnline: showOffline,
      onResync: () => {
        // The first connection always asks for this, and the page is about to
        // load everything anyway. Reloading then would never end.
        if (loaded) reloadWhenSafe('Some changes were missed while whim could not be reached.');
        loaded = true;
        resolve();
      },
      onSignedOut: () => reloadWhenSafe('This browser was signed out.'),
      onWorkspaceChanged: () => {
        otherWorkspace = true;
        reloadWhenSafe(WORKSPACE_CHANGED);
      },
    });
    setTimeout(resolve, CONNECT_LIMIT_MS);
  });
}

function showOffline(online: boolean): void {
  const shown = document.querySelector('.web-offline');
  if (online) shown?.remove();
  if (online || shown) return;
  const note = document.createElement('div');
  note.className = 'web-offline';
  note.setAttribute('role', 'status');
  note.textContent = 'Not connected to whim. Trying again…';
  document.body.append(note);
}

/** Inject the renderer bundle now that `window.whimAPI` exists. */
function loadRenderer(): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.type = 'module';
    script.src = __WHIM_DESKTOP_ENTRY__;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Part of whim could not be loaded.'));
    document.body.appendChild(script);
  });
}

/** Make sure this browser is signed in. Waits for whim, and for the user when a token is needed. */
async function signIn(client: WebRemoteClient): Promise<void> {
  let token = new URLSearchParams(window.location.search).get('token');
  // The token only signs this browser in, so don't leave it in the address or the history.
  window.history.replaceState(null, '', window.location.pathname);
  let problem = '';
  for (;;) {
    try {
      if (token) {
        await client.pair(token);
        return;
      }
      if (await client.checkSession()) return;
      token = await askForToken(problem);
      problem = '';
    } catch (error) {
      const { code, message } = error as WebRemoteError;
      if (code === 'offline') {
        await showUnreachable(message);
      } else if (token) {
        // An old link doesn't sign out a browser that is still signed in.
        token = null;
        problem = message;
      } else throw error;
    }
  }
}

function askForToken(problem: string): Promise<string> {
  const card = showCard(`
    <form>
      <h1>whim</h1>
      <p>On your computer, open whim and go to Settings &rarr; Remote. Scan the QR code there, or enter the pairing token.</p>
      <input aria-label="Pairing token" placeholder="Pairing token" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required>
      <p class="web-boot-error" role="alert"></p>
      <button>Connect</button>
    </form>`);
  card.querySelector('.web-boot-error')!.textContent = problem;
  const input = card.querySelector('input')!;
  input.focus();
  return new Promise((resolve) => {
    card.querySelector('form')!.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!input.value.trim()) return;
      card.remove();
      resolve(input.value.trim());
    });
  });
}

/** Resolves when it is time to try again. */
function showUnreachable(message: string): Promise<void> {
  const card = showCard('<h1>whim</h1><p role="alert"></p><button type="button">Try again</button>');
  card.querySelector('p')!.textContent = message;
  return new Promise<void>((resolve) => {
    card.querySelector('button')!.addEventListener('click', () => resolve());
    setTimeout(resolve, RETRY_MS);
  }).finally(() => card.remove());
}

function showCard(html: string): HTMLElement {
  const card = document.createElement('div');
  card.className = 'web-boot';
  card.innerHTML = html;
  document.body.append(card);
  return card;
}

boot().catch((error) => {
  console.error('[web] boot failed', error);
  const card = showCard('<h1>whim could not start</h1><p role="alert"></p><button type="button">Reload</button>');
  card.querySelector('p')!.textContent = error instanceof WebRemoteError ? error.message : 'Reload the page to try again.';
  card.querySelector('button')!.addEventListener('click', () => window.location.reload());
});
