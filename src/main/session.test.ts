import { beforeEach, expect, it, vi } from 'vitest';

const { existsSync, launchInTerminal } = vi.hoisted(() => ({
  existsSync: vi.fn<(p: unknown) => boolean>(),
  launchInTerminal: vi.fn(async () => {}),
}));
vi.mock('electron', () => ({ app: { getAppPath: () => '/mock/app' } }));
vi.mock('fs', async () => ({ ...await vi.importActual<typeof import('fs')>('fs'), existsSync }));
vi.mock('./platform/terminal', () => ({ launchInTerminal }));

import { getBundledCopilotCandidates } from './copilot-runtime-path';

async function loadSession() {
  // The bundled CLI path is resolved once per process; isolate each case.
  vi.resetModules();
  return import('./session');
}

beforeEach(() => vi.clearAllMocks());

it('resumes a session with the bundled CLI, without uploading it to GitHub', async () => {
  existsSync.mockReturnValue(true);
  const { launchSessionInTerminal } = await loadSession();
  await launchSessionInTerminal('s1', '/work', '/signal');
  expect(launchInTerminal).toHaveBeenCalledWith({
    command: getBundledCopilotCandidates('/mock/app')[0], args: ['--sync-session=off', '--resume=s1'], cwd: '/work', signalPath: '/signal',
  });
});

it('reports a missing bundled CLI instead of looking for another install', async () => {
  existsSync.mockReturnValue(false);
  const { launchCliInTerminal } = await loadSession();
  await expect(launchCliInTerminal(['--version'], '/work')).rejects.toThrow('Reinstall whim');
  expect(launchInTerminal).not.toHaveBeenCalled();
});
