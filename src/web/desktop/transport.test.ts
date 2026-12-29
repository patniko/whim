import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebRemoteEvent } from '../../main/web/event-hub';
import { createWebTransport } from './transport';

const event = (channel: string, ...args: unknown[]): WebRemoteEvent => ({
  channel: 'flattened', payload: null, timestamp: '', seq: 1, source: { channel, args },
});

const client = { invoke: vi.fn(async () => 'answer'), upload: vi.fn(async () => 'uploaded') };
const create = () => createWebTransport(client as never);
const openWindow = vi.fn();
const openCanvasTarget = vi.fn(async () => {});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('window', { open: openWindow, openCanvasTarget });
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone)' });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('web transport', () => {
  describe('invoke', () => {
    it('passes a command and its answer through', async () => {
      await expect(create().transport.invoke('space:update', 'id-1', { client: 'x' })).resolves.toBe('answer');
      expect(client.invoke).toHaveBeenCalledWith('space:update', 'id-1', { client: 'x' });
    });

    it('refuses what a browser may not do, without asking', async () => {
      const { transport } = create();
      for (const call of [['workspace:select'], ['hotkeys:get'], ['settings:set', 'theme', 'dark'], ['no:such-channel']] as const) {
        await expect(transport.invoke(...call as [string])).rejects.toThrow('This only works in the desktop app.');
      }
      expect(client.invoke).not.toHaveBeenCalled();
      await transport.invoke('settings:set', 'focused_intent', 'space-1');
      expect(client.invoke).toHaveBeenCalledOnce();
    });

    // The pin button is drawn from this answer, and a tab is never pinned.
    it('answers for the browser what the computer can not know', async () => {
      const { transport } = create();
      await expect(transport.invoke('window:get-pinned')).resolves.toBe(false);
      await transport.invoke('shell:openExternal', 'https://github.com/login/device');
      await transport.invoke('shell:openExternal', 'javascript:alert(1)');
      expect(openWindow.mock.calls).toEqual([['https://github.com/login/device', '_blank', 'noopener,noreferrer']]);
      expect(client.invoke).not.toHaveBeenCalled();
    });

    it('sends pasted files and recordings as bytes', async () => {
      const { transport } = create();
      await expect(transport.invoke('canvas:paste-file', 'space', 'a.png', [137, 80])).resolves.toBe('uploaded');
      await transport.invoke('voice:transcribe', [0.5, -0.25]);
      const [paste, voice] = client.upload.mock.calls as unknown as Array<[string, unknown[], ArrayBuffer]>;
      expect(paste.slice(0, 2)).toEqual(['canvas:paste-file', ['space', 'a.png']]);
      expect([...new Uint8Array(paste[2])]).toEqual([137, 80]);
      expect(voice.slice(0, 2)).toEqual(['voice:transcribe', []]);
      expect([...new Float32Array(voice[2])]).toEqual([0.5, -0.25]);
    });
  });

  describe('events', () => {
    it('reach the listeners of exactly the channel the interface subscribed to, with all arguments', () => {
      const { transport, dispatch } = create();
      const mine = vi.fn();
      const other = vi.fn();
      transport.on('chat:event:agent-9', mine);
      transport.on('chat:event:agent-3', other);
      dispatch(event('chat:event:agent-9', { type: 'session.idle' }, 'second'));
      expect(mine.mock.calls[0].slice(1)).toEqual([{ type: 'session.idle' }, 'second']);
      expect(other).not.toHaveBeenCalled();
    });

    it('reach every listener, even when one leaves or fails meanwhile', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { transport, dispatch } = create();
      const last = vi.fn();
      const once = vi.fn(() => transport.removeListener('workspace:changed', once));
      transport.on('workspace:changed', once);
      transport.on('workspace:changed', () => { throw new Error('bad listener'); });
      transport.on('workspace:changed', last);
      dispatch(event('workspace:changed', null));
      dispatch(event('workspace:changed', null));
      expect([once.mock.calls.length, last.mock.calls.length]).toEqual([1, 2]);
    });
  });

  // There is no second window in a browser, so "New space" created one that never showed up.
  it('opens a canvas in the page when the interface asks for a window, and drops other window commands', () => {
    const { transport } = create();
    const target = { kind: 'page', spaceId: 'space', page: 'notes', title: 'Notes' };
    transport.send('canvas-window:open-page', target);
    transport.send('window:hide');
    expect(openCanvasTarget.mock.calls).toEqual([[target]]);
  });

  it('reports the platform of the device in use, not of the computer', () => {
    expect(create().transport.platform).toBe('darwin');
  });
});
