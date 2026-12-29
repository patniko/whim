import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { validateMcpServers, validateCliTools, validateSandboxPolicy, validateWebRemoteConfig } from './validators';
import { DEFAULT_SANDBOX_POLICY, type SandboxPolicy } from '../shared/ipc-contract';

// These are pure validation functions — no Electron mocking needed

describe('validateMcpServers', () => {
  it('rejects non-array input', () => {
    expect(validateMcpServers('not an array')).toEqual({ error: 'invalid payload' });
    expect(validateMcpServers(null)).toEqual({ error: 'invalid payload' });
    expect(validateMcpServers(42)).toEqual({ error: 'invalid payload' });
  });

  it('returns empty array for empty input', () => {
    expect(validateMcpServers([])).toEqual([]);
  });

  it('validates a valid stdio server', () => {
    const result = validateMcpServers([
      { name: 'test-server', type: 'stdio', command: 'npx', args: ['-y', 'pkg'], tools: ['*'] },
    ]);
    expect(result).toEqual([
      { name: 'test-server', type: 'stdio', command: 'npx', args: ['-y', 'pkg'], url: undefined, tools: ['*'] },
    ]);
  });

  it('validates a valid http server', () => {
    const result = validateMcpServers([
      { name: 'remote', type: 'http', url: 'http://localhost:3000/mcp', tools: ['tool1'] },
    ]);
    expect(result).toEqual([
      { name: 'remote', type: 'http', command: undefined, args: [], url: 'http://localhost:3000/mcp', tools: ['tool1'] },
    ]);
  });

  it('skips servers with empty name', () => {
    const result = validateMcpServers([
      { name: '', type: 'stdio', command: 'echo' },
    ]);
    expect(result).toEqual([]);
  });

  it('skips stdio servers without command', () => {
    const result = validateMcpServers([
      { name: 'bad', type: 'stdio' },
    ]);
    expect(result).toEqual([]);
  });

  it('skips http servers without url', () => {
    const result = validateMcpServers([
      { name: 'bad', type: 'http' },
    ]);
    expect(result).toEqual([]);
  });

  it('deduplicates by name (keeps first)', () => {
    const result = validateMcpServers([
      { name: 'dup', type: 'stdio', command: 'first' },
      { name: 'dup', type: 'stdio', command: 'second' },
    ]);
    expect(result).toHaveLength(1);
    expect((result as any)[0].command).toBe('first');
  });

  it('trims name and command', () => {
    const result = validateMcpServers([
      { name: '  trimmed  ', type: 'stdio', command: '  echo  ' },
    ]);
    expect((result as any)[0].name).toBe('trimmed');
    expect((result as any)[0].command).toBe('echo');
  });

  it('defaults type to stdio for unknown types', () => {
    const result = validateMcpServers([
      { name: 'test', type: 'unknown', command: 'echo' },
    ]);
    expect((result as any)[0].type).toBe('stdio');
  });

  it('defaults tools to ["*"] when not provided', () => {
    const result = validateMcpServers([
      { name: 'test', type: 'stdio', command: 'echo' },
    ]);
    expect((result as any)[0].tools).toEqual(['*']);
  });

  it('filters non-string args', () => {
    const result = validateMcpServers([
      { name: 'test', type: 'stdio', command: 'echo', args: ['valid', 42, null, 'also-valid'] },
    ]);
    expect((result as any)[0].args).toEqual(['valid', 'also-valid']);
  });

  it.each([
    ['npx -y @modelcontextprotocol/server-github', 'npx', ['-y', '@modelcontextprotocol/server-github']],
    ['uvx tool --name="two words" \'{"a": 1}\' ~/docs', 'uvx', ['tool', '--name=two words', '{"a": 1}', path.join(os.homedir(), 'docs')]],
    // A path with spaces needs no quotes when the file is there.
    [`${__filename} --stdio`, __filename, ['--stdio']],
  ])('splits the command line %s', (command, program, args) => {
    expect(validateMcpServers([{ name: 'typed', type: 'stdio', command, args: [] }]))
      .toEqual([{ name: 'typed', type: 'stdio', command: program, args, url: undefined, tools: ['*'] }]);
  });

  it('skips non-object entries', () => {
    const result = validateMcpServers([null, undefined, 'string', 42, { name: 'ok', type: 'stdio', command: 'echo' }]);
    expect(result).toHaveLength(1);
  });
});

describe('validateCliTools', () => {
  it('rejects non-array input', () => {
    expect(validateCliTools('not an array')).toEqual({ error: 'invalid payload' });
    expect(validateCliTools(null)).toEqual({ error: 'invalid payload' });
  });

  it('returns empty array for empty input', () => {
    expect(validateCliTools([])).toEqual([]);
  });

  it('validates a valid tool', () => {
    const result = validateCliTools([
      { name: 'gh', description: 'GitHub CLI for operations' },
    ]);
    expect(result).toEqual([
      { name: 'gh', description: 'GitHub CLI for operations' },
    ]);
  });

  it('skips tools with empty name', () => {
    const result = validateCliTools([
      { name: '', description: 'something' },
    ]);
    expect(result).toEqual([]);
  });

  it('skips tools with empty description', () => {
    const result = validateCliTools([
      { name: 'gh', description: '' },
    ]);
    expect(result).toEqual([]);
  });

  it('deduplicates by name', () => {
    const result = validateCliTools([
      { name: 'gh', description: 'first' },
      { name: 'gh', description: 'second' },
    ]);
    expect(result).toHaveLength(1);
    expect((result as any)[0].description).toBe('first');
  });

  it('trims name and description', () => {
    const result = validateCliTools([
      { name: '  gh  ', description: '  GitHub CLI  ' },
    ]);
    expect((result as any)[0].name).toBe('gh');
    expect((result as any)[0].description).toBe('GitHub CLI');
  });

  it('truncates description to 500 chars', () => {
    const longDesc = 'x'.repeat(600);
    const result = validateCliTools([
      { name: 'tool', description: longDesc },
    ]);
    expect((result as any)[0].description).toHaveLength(500);
  });

  it('skips non-object entries', () => {
    const result = validateCliTools([null, 'string', { name: 'ok', description: 'valid' }]);
    expect(result).toHaveLength(1);
  });
});

describe('validateSandboxPolicy', () => {
  const valid = (raw: unknown) => {
    const policy = validateSandboxPolicy(raw);
    if ('error' in policy) throw new Error(policy.error);
    return policy;
  };

  it('rejects non-object input', () => {
    expect(validateSandboxPolicy(null)).toEqual({ error: 'invalid payload' });
    expect(validateSandboxPolicy('not a policy')).toEqual({ error: 'invalid payload' });
  });

  it('fills in defaults for missing and mistyped fields', () => {
    expect(valid({})).toEqual(DEFAULT_SANDBOX_POLICY);
    expect(valid({ scopeToSpaceFolder: 'yes', allowOutbound: 1, extraReadwritePaths: 'no list', enforcementMode: 'whatever' }))
      .toEqual(DEFAULT_SANDBOX_POLICY);
  });

  it('keeps valid fields', () => {
    const policy: SandboxPolicy = {
      ...DEFAULT_SANDBOX_POLICY,
      scopeToSpaceFolder: false,
      allowOutbound: true,
      allowMcpServers: true,
      allowWebFetch: true,
      allowLocalNetwork: true,
      enforcementMode: 'mxc-only',
    };
    expect(valid(policy)).toEqual(policy);
  });

  it('cleans up folders and expands "~", which nothing would enforce as typed', () => {
    const folder = path.resolve('work');
    const policy = valid({
      extraReadwritePaths: [`  ${folder}  `, folder, '', 123],
      extraDeniedPaths: ['~/.ssh'],
    });
    expect(policy.extraReadwritePaths).toEqual([folder]);
    expect(policy.extraDeniedPaths).toEqual([path.join(os.homedir(), '.ssh')]);
  });

  it('refuses a relative folder instead of storing a rule that protects nothing', () => {
    expect(validateSandboxPolicy({ extraDeniedPaths: ['secrets'] })).toEqual({ error: expect.stringContaining('"secrets"') });
  });

  it('caps the number of folders', () => {
    const huge = Array.from({ length: 200 }, (_, i) => path.resolve(`path${i}`));
    expect(valid({ extraReadwritePaths: huge }).extraReadwritePaths).toHaveLength(64);
  });
});

describe('validateWebRemoteConfig', () => {
  const form = {
    port: 37373,
    selections: [{ kind: 'address', address: '127.0.0.1' }],
    tlsMode: 'auto',
    tlsCertPath: '',
    tlsKeyPath: '',
    allowedHosts: [],
  };

  it.each([
    [{ port: 80 }, 'port'],
    [{ selections: [] }, 'interfaces'],
    [{ tlsMode: 'custom', tlsCertPath: path.resolve('missing.pem'), tlsKeyPath: path.resolve('missing.key') }, 'certificate'],
    [{ allowedHosts: ['https://whim.example.com'] }, 'hostnames'],
    [{ allowedHosts: ['*.example.com'] }, 'hostnames'],
  ])('names the field to correct for %j', (change, field) => {
    expect(validateWebRemoteConfig({ ...form, ...change })).toEqual({ error: expect.any(String), field });
  });

  it('drops ports from hostnames, which would keep the certificate from being issued', () => {
    expect(validateWebRemoteConfig({ ...form, allowedHosts: ['Whim.example.com:8443', '[::1]:8443', 'whim.example.com'] }))
      .toMatchObject({ webRemoteAllowedHosts: ['whim.example.com', '::1'] });
  });

  it('leaves the stored certificate paths alone in automatic mode', () => {
    expect(validateWebRemoteConfig(form)).not.toHaveProperty('webRemoteTlsCertPath');
  });
});
