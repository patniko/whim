import { describe, expect, it, vi } from 'vitest';
import type { WebRemoteBindSelection, WebRemoteInterface } from '../../shared/ipc-contract';

vi.mock('os', async (original) => ({
  ...await original<typeof import('os')>(),
  networkInterfaces: () => ({
    en0: [
      { address: 'fe80::1c:2', family: 'IPv6', internal: false },
      { address: '2001:db8::5', family: 'IPv6', internal: false },
      { address: '192.168.1.20', family: 'IPv4', internal: false },
    ],
  }),
}));

import {
  classifyInterfaceScope,
  defaultBindSelections,
  interfaceFingerprint,
  listWebRemoteInterfaces,
  migrateBindAddresses,
  normalizeBindSelections,
  pickPhoneAddress,
  reachableAddresses,
  resolveBindSelections,
} from './interfaces';

function iface(partial: Partial<WebRemoteInterface> & { name: string; address: string }): WebRemoteInterface {
  const family = partial.family ?? 'IPv4';
  const internal = partial.internal ?? false;
  const scope = partial.scope ?? classifyInterfaceScope(partial.name, partial.address, internal);
  return {
    name: partial.name,
    address: partial.address,
    family,
    internal,
    scope,
    label: partial.label ?? `${partial.name} (${partial.address})`,
  };
}

describe('classifyInterfaceScope', () => {
  it('classifies loopback', () => {
    expect(classifyInterfaceScope('lo0', '127.0.0.1', true)).toBe('loopback');
    expect(classifyInterfaceScope('lo0', '127.0.0.1', false)).toBe('loopback');
    expect(classifyInterfaceScope('lo0', '::1', false)).toBe('loopback');
  });

  it('classifies RFC1918 and link-local as private', () => {
    expect(classifyInterfaceScope('en0', '10.1.2.3', false)).toBe('private');
    expect(classifyInterfaceScope('en0', '172.16.0.1', false)).toBe('private');
    expect(classifyInterfaceScope('en0', '172.32.0.1', false)).toBe('public');
    expect(classifyInterfaceScope('en0', '192.168.1.10', false)).toBe('private');
    expect(classifyInterfaceScope('en0', '169.254.1.1', false)).toBe('private');
    expect(classifyInterfaceScope('en0', 'fd00::1', false)).toBe('private');
  });

  it('classifies CGNAT space and tunnel devices as vpn, without vendor checks', () => {
    expect(classifyInterfaceScope('en0', '100.64.0.1', false)).toBe('vpn');
    expect(classifyInterfaceScope('en0', '100.127.255.254', false)).toBe('vpn');
    // 100.128.x is outside 100.64.0.0/10 and is ordinary public space.
    expect(classifyInterfaceScope('en0', '100.128.0.1', false)).toBe('public');
    expect(classifyInterfaceScope('utun3', '10.5.0.2', false)).toBe('vpn');
    expect(classifyInterfaceScope('wg0', '192.168.9.2', false)).toBe('vpn');
  });

  it('classifies routable addresses as public', () => {
    expect(classifyInterfaceScope('en0', '203.0.113.9', false)).toBe('public');
    expect(classifyInterfaceScope('en0', '2606:4700::1111', false)).toBe('public');
  });
});

describe('normalizeBindSelections', () => {
  it('falls back to loopback for garbage input', () => {
    expect(normalizeBindSelections(undefined)).toEqual(defaultBindSelections());
    expect(normalizeBindSelections([])).toEqual(defaultBindSelections());
    expect(normalizeBindSelections([null, 42, {}])).toEqual(defaultBindSelections());
  });

  it('accepts legacy bare address strings', () => {
    expect(normalizeBindSelections(['192.168.1.5'])).toEqual([
      { kind: 'address', address: '192.168.1.5' },
    ]);
  });

  it('deduplicates equivalent selections', () => {
    const result = normalizeBindSelections([
      { kind: 'interface', interfaceName: 'utun4', family: 'IPv4' },
      { kind: 'interface', interfaceName: 'utun4', family: 'IPv4' },
      { kind: 'interface', interfaceName: 'utun4', family: 'IPv6' },
    ]);
    expect(result).toHaveLength(2);
  });

  it('keeps a selection whose interface is not currently present', () => {
    const result = normalizeBindSelections([
      { kind: 'interface', interfaceName: 'utun99', family: 'IPv4' },
    ]);
    expect(result).toEqual([{ kind: 'interface', interfaceName: 'utun99', family: 'IPv4' }]);
  });
});

describe('migrateBindAddresses', () => {
  const interfaces = [
    iface({ name: 'lo0', address: '127.0.0.1', internal: true }),
    iface({ name: 'en0', address: '192.168.1.20' }),
    iface({ name: 'utun4', address: '100.90.1.2' }),
  ];

  it('promotes routable addresses to durable interface selections', () => {
    expect(migrateBindAddresses(['192.168.1.20', '100.90.1.2'], interfaces)).toEqual([
      { kind: 'interface', interfaceName: 'en0', family: 'IPv4' },
      { kind: 'interface', interfaceName: 'utun4', family: 'IPv4' },
    ]);
  });

  it('keeps loopback pinned rather than widening to the whole interface', () => {
    expect(migrateBindAddresses(['127.0.0.1'], interfaces)).toEqual([
      { kind: 'address', address: '127.0.0.1' },
    ]);
  });

  it('preserves addresses whose interface is currently down', () => {
    expect(migrateBindAddresses(['10.55.0.9'], interfaces)).toEqual([
      { kind: 'address', address: '10.55.0.9' },
    ]);
  });
});

describe('listWebRemoteInterfaces', () => {
  // They need a zone id, so nothing can listen on them by address.
  it('leaves out link-local IPv6 addresses', () => {
    expect(listWebRemoteInterfaces().map((entry) => entry.address)).toEqual(['192.168.1.20', '2001:db8::5']);
  });
});

describe('resolveBindSelections', () => {
  const interfaces = [
    iface({ name: 'lo0', address: '127.0.0.1', internal: true }),
    iface({ name: 'en0', address: '192.168.1.20' }),
    iface({ name: 'en0', address: '192.168.1.21' }),
  ];

  it('resolves an interface selection to all of its current addresses', () => {
    const [resolved] = resolveBindSelections(
      [{ kind: 'interface', interfaceName: 'en0', family: 'IPv4' }],
      interfaces,
    );
    expect(resolved.addresses).toEqual(['192.168.1.20', '192.168.1.21']);
    expect(resolved.scope).toBe('private');
  });

  it('reports an unavailable interface as pending rather than dropping it', () => {
    const [resolved] = resolveBindSelections(
      [{ kind: 'interface', interfaceName: 'utun99', family: 'IPv4' }],
      interfaces,
    );
    expect(resolved.addresses).toEqual([]);
    expect(resolved.label).toContain('not currently available');
  });

  const addressesOf = (selection: WebRemoteBindSelection, available = interfaces) =>
    resolveBindSelections([selection], available)[0].addresses;

  it('follows an interface across renumbering', () => {
    const selection: WebRemoteBindSelection = { kind: 'interface', interfaceName: 'en0', family: 'IPv4' };
    expect(addressesOf(selection)).toEqual(['192.168.1.20', '192.168.1.21']);
    expect(addressesOf(selection, [iface({ name: 'en0', address: '10.0.0.7' })])).toEqual(['10.0.0.7']);
  });

  it('resolves the all-interfaces selection to a wildcard address', () => {
    expect(addressesOf({ kind: 'all', family: 'IPv4' })).toEqual(['0.0.0.0']);
    expect(addressesOf({ kind: 'all', family: 'IPv6' })).toEqual(['::']);
  });

  it('treats loopback addresses as always available', () => {
    expect(addressesOf({ kind: 'address', address: '127.0.0.1' }, [])).toEqual(['127.0.0.1']);
  });

  it('reports a pinned address whose interface vanished as unavailable', () => {
    expect(addressesOf({ kind: 'address', address: '192.168.5.5' })).toEqual([]);
  });
});

describe('addresses shown to the user', () => {
  const interfaces = [
    iface({ name: 'utun4', address: '100.90.1.2' }),
    iface({ name: 'bridge100', address: '192.168.64.1' }),
    iface({ name: 'en0', address: '192.168.1.20' }),
    iface({ name: 'en0', address: '2001:db8::5', family: 'IPv6' }),
    iface({ name: 'lo0', address: '127.0.0.1', internal: true }),
  ];

  it('spells out "every interface", which is not an address a browser can open', () => {
    const v4 = ['100.90.1.2', '192.168.64.1', '192.168.1.20', '127.0.0.1'];
    expect(reachableAddresses(['0.0.0.0'], interfaces)).toEqual(v4);
    // An IPv6 wildcard accepts IPv4 connections as well.
    expect(reachableAddresses(['::'], interfaces)).toEqual(expect.arrayContaining([...v4, '2001:db8::5']));
    expect(reachableAddresses(['127.0.0.1'], interfaces)).toEqual(['127.0.0.1']);
  });

  it('sends a phone to the local network before a VPN or a virtual machine network', () => {
    const pick = (...addresses: string[]) => pickPhoneAddress(addresses, interfaces);
    expect(pick('100.90.1.2', '192.168.64.1', '192.168.1.20', '127.0.0.1')).toBe('192.168.1.20');
    expect(pick('100.90.1.2', '192.168.64.1')).toBe('100.90.1.2');
    expect(pick('127.0.0.1')).toBeNull();
  });
});

describe('interfaceFingerprint', () => {
  it('is stable under ordering and changes when an address changes', () => {
    const a = [iface({ name: 'en0', address: '192.168.1.20' }), iface({ name: 'lo0', address: '127.0.0.1', internal: true })];
    const b = [a[1], a[0]];
    expect(interfaceFingerprint(a)).toBe(interfaceFingerprint(b));
    expect(interfaceFingerprint(a)).not.toBe(
      interfaceFingerprint([iface({ name: 'en0', address: '192.168.1.21' })]),
    );
  });
});
