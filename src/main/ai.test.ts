import { afterEach, describe, it, expect, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';

// ai.ts indirectly imports electron via ./config. Mock before the import.
vi.mock('electron', () => ({
  app: { getPath: () => path.join(os.tmpdir(), 'whim-ai-test') },
}));

// The SDK is imported as values (CopilotClient etc.) at module top level.
// We never call them in these tests — provide stubs that satisfy the imports
// without dragging the real SDK into the test process.
vi.mock('@microsoft/copilot-sdk', () => ({
  CopilotClient: class {},
  CopilotSession: class {},
  RuntimeConnection: class {},
}));

vi.mock('./config', () => ({
  getConfigValue: vi.fn(() => null),
  setConfigValue: vi.fn(),
}));

vi.mock('./session', () => ({
  resolveCopilotCliPath: vi.fn(() => '/mock/cli'),
}));

import { getLocalTimeContext } from './ai';

describe('getLocalTimeContext', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['America/Los_Angeles', '2026-04-17T05:30:00Z', '2026-04-16T22:30:00-07:00, Thursday (America/Los_Angeles)'],
    ['Australia/Adelaide', '2026-12-31T20:00:00Z', '2027-01-01T06:30:00+10:30, Friday (Australia/Adelaide)'],
  ])('gives the wall clock in %s, also when UTC is on another day', (zone, now, expected) => {
    vi.stubEnv('TZ', zone);
    expect(getLocalTimeContext(new Date(now)).split('\n')[0]).toBe(`Current local time: ${expected}`);
  });
});
