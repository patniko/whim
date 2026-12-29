import { Notification } from 'electron';

export interface NotificationButton {
  text: string;
  press: () => void;
}

const shown = new Set<Notification>();
const MAX_SHOWN = 50;

/**
 * Show a notification and hold on to it. One that is garbage-collected stops
 * responding to clicks, even while it is still on screen. Returns a function
 * that takes it down.
 */
export function showNotification(
  options: Electron.NotificationConstructorOptions, onClick?: () => void, buttons: NotificationButton[] = [],
): () => void {
  try {
    if (!Notification.isSupported()) return () => {};
    const notification = new Notification({
      ...options,
      ...(buttons.length ? { actions: buttons.map(({ text }) => ({ type: 'button' as const, text })) } : {}),
    });
    const release = () => { shown.delete(notification); };
    notification.on('click', () => { release(); onClick?.(); });
    notification.on('action', ({ actionIndex }) => { release(); buttons[actionIndex]?.press(); });
    // On Windows, one that timed out can still be answered from the notification center.
    notification.on('close', ({ reason }) => { if (reason !== 'timedOut') release(); });
    notification.on('failed', (_event, error) => { release(); console.warn('[notification] Could not be shown:', error); });
    shown.add(notification);
    // Not every system reports that a notification went away.
    if (shown.size > MAX_SHOWN) shown.delete([...shown][0]);
    notification.show();
    return () => { release(); notification.close(); };
  } catch (error) {
    console.warn('[notification] Could not be shown:', error);
    return () => {};
  }
}
