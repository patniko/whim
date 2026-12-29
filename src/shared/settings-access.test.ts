import { describe, expect, it } from 'vitest';
import { canReadSetting, canWriteSetting } from './settings-access';

describe('settings access policy', () => {
  it('allows the settings the renderer needs in order to start', () => {
    // The renderer's entire bootstrap hangs off workspace_root: it chooses
    // between the setup flow and the real interface. Denying it meant the web
    // interface silently never mounted.
    expect(canReadSetting('workspace_root')).toBe(true);
    expect(canReadSetting('theme')).toBe(true);
    expect(canReadSetting('font')).toBe(true);
  });

  it('refuses unknown keys rather than defaulting to readable', () => {
    expect(canReadSetting('auto_download_updates')).toBe(false);
    expect(canReadSetting('some_setting_added_next_year')).toBe(false);
    expect(canReadSetting('')).toBe(false);
  });

  it('lets a browser change what it shows, never how whim behaves', () => {
    expect(canWriteSetting('focused_intent')).toBe(true);
    for (const key of ['model', 'theme', 'remoteAutoEnable', 'auto_download_updates', 'workspace_root']) {
      expect(canWriteSetting(key), key).toBe(false);
    }
  });

  it('refuses non-string keys', () => {
    // args[0] arrives from a remote JSON body and is not guaranteed to be a
    // string; Set.has would happily return false, but an object key could
    // otherwise reach the config reader.
    expect(canReadSetting(undefined)).toBe(false);
    expect(canReadSetting({ toString: () => 'theme' })).toBe(false);
    expect(canWriteSetting(['focused_intent'])).toBe(false);
  });
});
