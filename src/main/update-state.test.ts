import { describe, expect, it } from 'vitest';
import type { UpdateState } from '../shared/types';
import { describeUpdateError, startChecking, updateAvailable, updateDownloaded, updateFailed, updateNotAvailable } from './update-state';

const idle: UpdateState = { status: 'idle', currentVersion: '1.0.0' };
const available: UpdateState = { ...idle, status: 'available', version: '1.1.0' };
const checking: UpdateState = { ...idle, status: 'checking' };
const offline = new Error('net::ERR_INTERNET_DISCONNECTED');

describe('what the user sees of an update', () => {
  it('says that there is nothing new only to someone who asked', () => {
    expect(updateNotAvailable(checking, 'manual', 5)).toMatchObject({ status: 'up-to-date', lastCheckedAt: 5 });
    expect(updateNotAvailable(checking, 'auto', 5)).toMatchObject({ status: 'idle', lastCheckedAt: 5 });
  });

  it('starts over cleanly after a failure', () => {
    const failed: UpdateState = { ...idle, status: 'error', error: 'x', version: '1.1.0', progress: 40 };
    expect(updateNotAvailable(startChecking(failed, 'manual'), 'manual', 5))
      .toEqual({ status: 'up-to-date', currentVersion: '1.0.0', checkInitiatedBy: 'manual', lastCheckedAt: 5 });
    expect(updateDownloaded(updateAvailable(failed, '1.2.0', true, 'auto')))
      .toMatchObject({ status: 'downloaded', version: '1.2.0', progress: 100, error: undefined });
  });

  it('leaves an update the user has yet to decide about alone in the background', () => {
    expect(startChecking(available, 'auto')).toBe(available);
    expect(updateAvailable(available, '1.1.0', false, 'auto')).toBe(available);
    expect(updateFailed(available, new Error('Broken'), 'auto')).toBe(available);
    expect(updateAvailable(available, '1.2.0', false, 'auto')).toMatchObject({ status: 'available', version: '1.2.0' });
    expect(startChecking(available, 'manual').status).toBe('checking');
    expect(updateAvailable(available, '1.1.0', false, 'manual')).not.toBe(available);
  });

  it('shows failures, but not a background check that was offline', () => {
    expect(updateFailed(checking, offline, 'auto')).toEqual(idle);
    expect(updateFailed(checking, offline, 'manual', 5)).toMatchObject({ status: 'error', lastCheckedAt: 5 });
    expect(updateFailed(checking, new Error('Not signed'), 'auto').status).toBe('error');
    expect(updateFailed({ ...idle, status: 'downloading' }, offline, 'auto').status).toBe('error');
  });

  it('explains a failure without technical details', () => {
    expect(describeUpdateError(offline)).toContain('internet connection');
    expect(describeUpdateError(new Error('Cannot update while running on a read-only volume.'))).toContain('Applications folder');
    expect(describeUpdateError(new Error('HttpError: 404 Not Found "method: GET url: https://…"')))
      .toBe('Something went wrong. The update log in Settings has the details.');
  });
});
