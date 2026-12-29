/**
 * Alerts for the phone client.
 *
 * Real Web Push needs a push service on the internet, which a computer on a
 * home network or VPN may not reach. So the page shows alerts itself, from the
 * events it already receives. That works while whim is open in the background,
 * for as long as the phone keeps the page running.
 */
import { promptDetail, promptFromEvent, promptTitle } from './interactions';

export type AlertState = 'on' | 'off' | 'unavailable';

export function alertState(): AlertState {
  if (typeof Notification === 'undefined') return 'unavailable';
  return Notification.permission === 'granted' ? 'on' : 'off';
}

/** Ask for permission and show a first alert as proof. Returns why it didn't work, or null. */
export async function turnOnAlerts(): Promise<string | null> {
  if (typeof Notification === 'undefined') {
    return 'This browser can\'t show alerts here. On an iPhone or iPad, add whim to your Home Screen and open it from there.';
  }
  const permission = await Notification.requestPermission();
  if (permission === 'denied') return 'Alerts are blocked. Allow notifications for this site in your browser\'s settings.';
  if (permission !== 'granted') return 'Alerts stay off until you allow them.';
  const shown = await showAlert('Alerts are on', 'whim tells you here when a worker needs you.', 'alerts-on');
  return shown ? null : 'This browser only shows alerts for sites it fully trusts. Add a trusted certificate in Settings on your computer.';
}

/** Alert the user when a worker needs an answer and nobody is looking. */
export function alertForEvent(channel: string, payload: unknown): void {
  if (alertState() !== 'on' || document.visibilityState === 'visible') return;
  const prompt = promptFromEvent(channel, payload);
  // The same tag replaces an alert for the same request instead of adding one.
  if (prompt) void showAlert(promptTitle(prompt), promptDetail(prompt), prompt.requestId);
}

async function showAlert(title: string, body: string, tag: string): Promise<boolean> {
  const options = { body, tag, icon: '/icon-256.png' };
  try {
    // Android only shows alerts from a service worker. Browsers refuse to run
    // one on a page whose certificate they don't trust, so there may be none.
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration?.active) await registration.showNotification(title, options);
    else new Notification(title, options).onclick = () => window.focus();
    return true;
  } catch (error) {
    console.warn('[web] Alert could not be shown:', error);
    return false;
  }
}

/** Module evaluation/React effects may run after the navigation load event. */
export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return;
  const register = () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      console.warn('[web] Offline shell registration failed');
    });
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
