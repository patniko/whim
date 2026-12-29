import { systemPreferences, type Session } from 'electron';

const isOwnPage = (url: string | undefined): boolean => /^copilot-whim:\/\/app(\/|$)/.test(url ?? '');

/** Let whim's own pages listen for dictation and copy text. Nothing else is allowed anything. */
export function setUpPermissions(session: Session): void {
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    if (!isOwnPage(details.requestingUrl)) return callback(false);
    if (permission === 'clipboard-sanitized-write') return callback(true);
    const wanted = 'mediaTypes' in details ? details.mediaTypes : undefined;
    if (permission !== 'media' || wanted?.includes('video')) return callback(false);
    if (process.platform !== 'darwin') return callback(true);
    systemPreferences.askForMediaAccess('microphone').then(callback, error => {
      console.warn('[main] Microphone permission request failed:', error);
      callback(false);
    });
  });
  session.setPermissionCheckHandler((_contents, permission, origin, details) => isOwnPage(origin)
    && (permission === 'clipboard-sanitized-write' || (permission === 'media' && details.mediaType !== 'video')));
}
