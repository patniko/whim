import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PermissionRequest } from '@microsoft/copilot-sdk';
import { DEFAULT_SANDBOX_POLICY, type AgentPersona, type SandboxPolicy } from '../../shared/ipc-contract';

vi.mock('electron', () => ({ app: { getPath: () => path.join(os.tmpdir(), 'whim-sandbox-launch-test') } }));

import { createEphemeralSessionFs } from './ephemeral-session-fs';
import { allowsWriting, buildRuntimeSandboxConfig, createSandbox, requireNoWayOut, sandboxBlock, sandboxInstructions } from './sandbox-launch';

const policy: SandboxPolicy = {
  scopeToSpaceFolder: true,
  extraReadwritePaths: ['~/shared'],
  extraReadonlyPaths: ['/reference'],
  extraDeniedPaths: ['/secret'],
  allowMcpServers: false,
  allowWebFetch: false,
  allowOutbound: false,
  allowLocalNetwork: true,
  enforcementMode: 'both',
};
const persona = (extra: Partial<AgentPersona> = {}): AgentPersona => (
  { id: 'a', handle: 'a', instructions: '', model: '', runLocation: 'local', sandboxed: true, sandboxPolicyOverride: policy, ...extra });

it('gives a sandbox to agents that ask for one and run on this computer', () => {
  expect(createSandbox(persona(), 'local')).toMatchObject({ policy, state: 'on' });
  expect(createSandbox(persona(), 'cloud')).toBeUndefined();
  expect(createSandbox(persona({ sandboxed: false }), 'local')).toBeUndefined();
  // An agent made for GitHub that has to continue here still gets the one it asks for.
  expect(createSandbox(persona({ runLocation: 'cloud' }), 'local')).toBeDefined();
});

// The runtime silently ignores a policy that is not nested under `userPolicy`
// and falls back to its own defaults, which allow outbound network.
it('puts the whole policy where the runtime reads it', () => {
  expect(buildRuntimeSandboxConfig(policy)).toEqual({
    enabled: true,
    allowBypass: true,
    addCurrentWorkingDirectory: true,
    userPolicy: {
      filesystem: { readwritePaths: ['~/shared'], readonlyPaths: ['/reference'], deniedPaths: ['/secret'] },
      network: { allowOutbound: false, allowLocalNetwork: true },
    },
  });
});

it('tells the agent its limits, except one that is there to show the sandbox at work', () => {
  const sandbox = createSandbox(persona(), 'local')!;
  const text = sandboxInstructions(sandbox);
  for (const part of ['your working directory, ~/shared', 'only read: /reference', 'not open: /secret', 'no network access']) expect(text).toContain(part);
  expect(sandboxInstructions({ ...sandbox, policy: { ...policy, enforcementMode: 'mxc-only' } })).toBe('');
});

it('asks about MCP servers that are left out of the sandbox, until one is allowed', () => {
  const sandbox = createSandbox(persona(), 'local')!;
  const request = { kind: 'mcp', serverName: 'files', toolName: 'read', toolTitle: 'Read a file', readOnly: true, args: { path: 'x' } } as PermissionRequest;
  expect(sandboxBlock(sandbox, request)).toMatchObject({ kind: 'mcp', target: 'files / read\n{\n  "path": "x"\n}', allowedDecisions: expect.arrayContaining(['allow-for-session']) });
  sandbox.allowedServers.add('files');
  expect(sandboxBlock(sandbox, request)).toBeNull();
});

describe('allowsWriting', () => {
  const root = path.resolve('/ws/space');
  const canvas = path.join(root, 'canvas.md');
  const writes = (extra: Partial<SandboxPolicy>, file = canvas) => (
    allowsWriting(createSandbox(persona({ sandboxPolicyOverride: { ...DEFAULT_SANDBOX_POLICY, scopeToSpaceFolder: false, ...extra } }), 'local')!, root, file));

  it('follows the policy, and a refusal wins over a permission', () => {
    expect(writes({ scopeToSpaceFolder: true })).toBe(true);
    expect(writes({})).toBe(false);
    expect(writes({ extraReadwritePaths: [path.resolve('/ws')] })).toBe(true);
    expect(writes({ extraReadwritePaths: [path.resolve('/ws/space-2')] })).toBe(false);
    expect(writes({ scopeToSpaceFolder: true, extraReadonlyPaths: [canvas] })).toBe(false);
    expect(writes({ scopeToSpaceFolder: true, extraDeniedPaths: [path.resolve('/ws')] })).toBe(false);
    expect(writes({ extraReadwritePaths: ['~/notes'] }, path.join(os.homedir(), 'notes', 'canvas.md'))).toBe(true);
  });
});

// The runtime can't see that a path is a link when a session has its own file system.
it.skipIf(process.platform === 'win32')('keeps an ephemeral agent from leaving its sandbox through a link', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whim-links-')));
  const [space, outside] = [path.join(root, 'space'), path.join(root, 'outside')];
  for (const folder of [outside, path.join(space, '.git', 'hooks'), path.join(space, 'notes')]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(outside, 'a.txt'), 'private');
  const link = (name: string, to: string) => { fs.symlinkSync(to, path.join(space, name)); return path.join(space, name); };
  const sandbox = createSandbox(persona(), 'local')!;
  const files = createEphemeralSessionFs((target, access) => requireNoWayOut(sandbox, space, target, access));
  const refused = expect.objectContaining({ code: 'EACCES' });
  try {
    const out = path.join(link('out', outside), 'a.txt');
    await expect(files.readFile(out)).rejects.toEqual(refused);
    await expect(files.writeFile(link('later', path.join(outside, 'new.txt')), 'x')).rejects.toEqual(refused);
    await expect(files.writeFile(path.join(link('hooks', path.join(space, '.git', 'hooks')), 'post-commit'), 'x')).rejects.toEqual(refused);
    expect(fs.readdirSync(outside)).toEqual(['a.txt']);

    await files.writeFile(path.join(link('alias', path.join(space, 'notes')), 'b.txt'), 'x');
    expect(fs.readFileSync(path.join(space, 'notes', 'b.txt'), 'utf-8')).toBe('x');
    // The runtime has asked the user about this one, by its real name.
    expect(await files.readFile(path.join(outside, 'a.txt'))).toBe('private');
    sandbox.state = 'off';
    expect(await files.readFile(out)).toBe('private');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
