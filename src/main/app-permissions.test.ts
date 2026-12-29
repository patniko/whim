import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ systemPreferences: { askForMediaAccess: async () => true } }));
import { setUpPermissions } from './app-permissions';

const PAGE = 'copilot-whim://app/renderer/index.html';

/** What each of the two permission questions Chromium asks is answered with. */
async function ask(permission: string, url: string, mediaType?: 'audio' | 'video'): Promise<[boolean, boolean]> {
  let request!: (contents: null, permission: string, callback: (granted: boolean) => void, details: object) => void;
  let check!: (contents: null, permission: string, origin: string, details: object) => boolean;
  setUpPermissions({
    setPermissionRequestHandler: (handler: never) => { request = handler; },
    setPermissionCheckHandler: (handler: never) => { check = handler; },
  } as never);
  const granted = await new Promise<boolean>(resolve => request(null, permission, resolve, {
    requestingUrl: url, ...(mediaType ? { mediaTypes: [mediaType] } : {}),
  }));
  return [granted, check(null, permission, url, { mediaType })];
}

it('lets only whim itself use the clipboard and the microphone', async () => {
  expect(await ask('clipboard-sanitized-write', PAGE)).toEqual([true, true]);
  expect(await ask('clipboard-read', PAGE)).toEqual([true, true]);
  expect(await ask('media', PAGE, 'audio')).toEqual([true, true]);
  for (const other of ['https://example.com/', 'copilot-whim://application/', 'whim-artifact://app/']) {
    expect(await ask('clipboard-sanitized-write', other)).toEqual([false, false]);
    expect(await ask('clipboard-read', other)).toEqual([false, false]);
    expect(await ask('media', other, 'audio')).toEqual([false, false]);
  }
});

it('refuses everything else', async () => {
  expect(await ask('media', PAGE, 'video')).toEqual([false, false]);
  expect(await ask('geolocation', PAGE)).toEqual([false, false]);
});
