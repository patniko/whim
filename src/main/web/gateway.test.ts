import { describe, expect, it, vi } from 'vitest';

// The registry installs handlers on ipcMain; the test only cares that it also
// records them, so a stub is enough to keep Electron out of the test process.
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../storage', () => ({ withWorkspaceContext: (run: () => unknown) => run() }));

import { invokeWebRemoteCommand } from './gateway';
import { registerIpcHandler } from '../ipc/registry';
import type { Space } from '../../shared/types';

describe('web remote gateway', () => {
  it('runs the desktop handler for an allowed command, with every argument as sent', async () => {
    const create = vi.fn((_event: unknown, ..._args: unknown[]) => ({ id: 'space-1' }) as Space);
    registerIpcHandler('space:create', create);

    // An empty body is how the capture box starts a blank canvas.
    await expect(invokeWebRemoteCommand('space:create', [{ body: '', client: 'Contoso' }]))
      .resolves.toEqual({ id: 'space-1' });
    expect(create.mock.calls[0].slice(1)).toEqual([{ body: '', client: 'Contoso' }]);
  });

  it('refuses commands a browser may not use, although the desktop registered them', async () => {
    const run = vi.fn();
    for (const channel of ['workspace:clear', 'personas:save', 'agent:disable-sandbox'] as const) {
      registerIpcHandler(channel, run);
      await expect(invokeWebRemoteCommand(channel, [])).rejects.toMatchObject({ code: 'channel_not_allowed', status: 403 });
    }
    await expect(invokeWebRemoteCommand('not:a:channel', [])).rejects.toMatchObject({ status: 403 });
    await expect(invokeWebRemoteCommand('shell:openPath', ['/'])).rejects.toMatchObject({ code: 'desktop_only' });
    expect(run).not.toHaveBeenCalled();
  });

  it('opens settings one key at a time', async () => {
    registerIpcHandler('settings:get', () => 'dark');
    registerIpcHandler('settings:set', () => ({ ok: true as const }));

    await expect(invokeWebRemoteCommand('settings:get', ['theme'])).resolves.toBe('dark');
    await expect(invokeWebRemoteCommand('settings:set', ['focused_intent', 'space-1'])).resolves.toEqual({ ok: true });

    const refused = { code: 'setting_not_allowed', status: 403 };
    await expect(invokeWebRemoteCommand('settings:get', ['auto_download_updates'])).rejects.toMatchObject(refused);
    await expect(invokeWebRemoteCommand('settings:set', ['model', 'other'])).rejects.toMatchObject(refused);
  });

  /**
   * `agent:disable-sandbox` is denied, but answering a sandbox prompt with
   * `disable` reaches the same `disableSandboxForSession`.
   */
  it('refuses to disable the sandbox through a sandbox prompt, but allows one operation', async () => {
    const resolve = vi.fn(() => ({ ok: true as const }));
    registerIpcHandler('agent:resolve-sandbox', resolve);

    await expect(invokeWebRemoteCommand('agent:resolve-sandbox', ['agent-1', 'req-1', 'disable']))
      .rejects.toMatchObject({ code: 'sandbox_disable_denied' });
    expect(resolve).not.toHaveBeenCalled();
    await expect(invokeWebRemoteCommand('agent:resolve-sandbox', ['agent-1', 'req-1', 'allow-once']))
      .resolves.toEqual({ ok: true });
  });
});
