import { describe, expect, it } from 'vitest';
import { createHostPolicy, parseHostHeader } from './hosts';

describe('parseHostHeader', () => {
  it('strips the port', () => {
    expect(parseHostHeader('example.com:8899')).toBe('example.com');
  });

  it('unwraps a bracketed IPv6 literal', () => {
    expect(parseHostHeader('[fd00::1]:8899')).toBe('fd00::1');
  });

  it('does not mistake an IPv6 group for a port', () => {
    expect(parseHostHeader('fd00::1')).toBe('fd00::1');
  });

  it('lowercases', () => {
    expect(parseHostHeader('Example.COM')).toBe('example.com');
  });
});

describe('createHostPolicy', () => {
  const policy = createHostPolicy({
    boundAddresses: ['192.168.1.20', 'fd00::5'],
    allowedHosts: ['whim.internal.example'],
  });

  it('allows loopback names', () => {
    expect(policy.allows('localhost:8899')).toBe(true);
    expect(policy.allows('127.0.0.1:8899')).toBe(true);
    expect(policy.allows('[::1]:8899')).toBe(true);
  });

  it('allows bound addresses', () => {
    expect(policy.allows('192.168.1.20:8899')).toBe(true);
    expect(policy.allows('[fd00::5]:8899')).toBe(true);
  });

  it('allows a hostname that was saved with a port', () => {
    expect(createHostPolicy({ boundAddresses: [], allowedHosts: ['whim.example.com:8443'] })
      .allows('whim.example.com')).toBe(true);
  });

  it('allows user-configured hostnames', () => {
    expect(policy.allows('whim.internal.example')).toBe(true);
    expect(policy.allows('WHIM.INTERNAL.EXAMPLE:443')).toBe(true);
  });

  it('rejects an arbitrary hostname', () => {
    expect(policy.allows('evil.example.com')).toBe(false);
  });

  it('rejects an address we are not bound to', () => {
    expect(policy.allows('10.0.0.9:8899')).toBe(false);
  });

  it('has no vendor-specific domain bypass', () => {
    expect(policy.allows('whim.tailnet-abc.ts.net')).toBe(false);
  });

  it('rejects a missing Host header instead of waving it through', () => {
    expect(policy.allows(undefined)).toBe(false);
    expect(policy.allows('')).toBe(false);
  });

  it('accepts bare IP literals only when bound to a wildcard', () => {
    const wildcard = createHostPolicy({ boundAddresses: ['0.0.0.0'], allowedHosts: [] });
    expect(wildcard.allows('10.0.0.9:8899')).toBe(true);
    // A DNS name is still attacker-controllable, so it stays rejected.
    expect(wildcard.allows('evil.example.com')).toBe(false);
  });
});

describe('allowsOrigin', () => {
  const policy = createHostPolicy({ boundAddresses: ['192.168.1.20'], allowedHosts: ['whim.example.com'] });

  it('accepts our own pages and clients that are not browsers', () => {
    expect(policy.allowsOrigin('https://192.168.1.20:37373', '192.168.1.20:37373')).toBe(true);
    expect(policy.allowsOrigin('https://whim.example.com', 'whim.example.com')).toBe(true);
    expect(policy.allowsOrigin('https://whim.example.com', 'whim.example.com:443')).toBe(true);
    expect(policy.allowsOrigin(undefined, '192.168.1.20:37373')).toBe(true);
  });

  // Browsers send our cookie to every port of a hostname, and SameSite ignores ports.
  it('refuses a page served from another port of the same computer', () => {
    expect(policy.allowsOrigin('http://localhost:3000', 'localhost:37373')).toBe(false);
    expect(policy.allowsOrigin('http://whim.example.com:3000', 'whim.example.com:37373')).toBe(false);
  });

  it('refuses other sites and malformed values', () => {
    for (const origin of ['http://evil.example', 'null', 'http://[', '']) {
      expect(policy.allowsOrigin(origin, 'localhost:37373')).toBe(origin === '');
    }
  });

  it('accepts a configured hostname when a reverse proxy replaced the Host header', () => {
    expect(policy.allowsOrigin('https://whim.example.com:8443', '127.0.0.1:37373')).toBe(true);
    expect(policy.allowsOrigin('https://other.example.com', '127.0.0.1:37373')).toBe(false);
  });
});
