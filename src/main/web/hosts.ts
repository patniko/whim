/**
 * Host-header validation.
 *
 * This is the DNS-rebinding defense: a malicious page can make a browser send
 * requests to our IP, but it cannot control the Host header, so we only accept
 * hosts we actually expect to be reached by.
 *
 * The allowlist is derived entirely from configuration — bound addresses, the
 * machine's own hostnames, and any extra hostnames the user added for a
 * reverse proxy. There are deliberately no vendor or product special-cases:
 * the previous implementation blanket-accepted an entire third-party domain
 * suffix regardless of what the user had selected, which silently bypassed
 * this check for anyone on that network.
 */
import * as net from 'net';
import * as os from 'os';
import { domainToASCII } from 'url';

export interface HostPolicyInput {
  /** Addresses the server is currently listening on. */
  boundAddresses: string[];
  /** Extra hostnames the user configured (e.g. a reverse-proxy hostname). */
  allowedHosts: string[];
}

export interface HostPolicy {
  allows: (hostHeader: string | undefined) => boolean;
  /** Whether a page at `origin` may act with this browser's session. */
  allowsOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
}

/** Strip the port and IPv6 brackets from a Host header value. */
export function parseHostHeader(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end > 0 ? trimmed.slice(1, end) : trimmed.slice(1);
  }
  // An IPv6 literal without brackets has more than one colon; don't treat the
  // final group as a port.
  const colonCount = (trimmed.match(/:/g) || []).length;
  if (colonCount > 1) return trimmed;
  return trimmed.split(':')[0];
}

/**
 * A hostname as typed in Settings, in the form a Host header carries it, or
 * null when it isn't one. A port is dropped: the header check ignores ports,
 * and a certificate can't be issued for a name that has one.
 */
export function normalizeHostname(value: string): string | null {
  const name = value.trim().toLowerCase().replace(/^\[([^\]]*)\](?::\d+)?$|^([^:]*):\d*$/, '$1$2');
  if (net.isIP(name)) return name;
  const host = domainToASCII(name);
  return /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(host) ? host : null;
}

function machineHostnames(): string[] {
  const hostname = os.hostname().toLowerCase();
  const short = hostname.split('.')[0];
  return [hostname, short, `${short}.local`].filter(Boolean);
}

export function createHostPolicy(input: HostPolicyInput): HostPolicy {
  const extraHosts = new Set(input.allowedHosts.map(parseHostHeader));
  const entries = new Set<string>([
    'localhost', '127.0.0.1', '::1',
    ...machineHostnames(),
    ...input.boundAddresses.map((address) => address.toLowerCase()),
    ...extraHosts,
  ]);
  const wildcardBind = input.boundAddresses.some((address) => address === '0.0.0.0' || address === '::');

  return {
    allows(hostHeader) {
      // A missing Host header used to be accepted. HTTP/1.1 requires one, and
      // accepting the absence gives an attacker a trivial way to skip this
      // check entirely — so treat it as a failure.
      if (!hostHeader) return false;
      const host = parseHostHeader(hostHeader);
      if (!host) return false;
      if (entries.has(host)) return true;
      // With a wildcard bind we cannot know every local address up front;
      // accept bare IP literals, which cannot be attacker-controlled DNS.
      return wildcardBind && net.isIP(host) !== 0;
    },

    allowsOrigin(origin, hostHeader) {
      // Only browsers send an Origin, and only browsers attach a session on their own.
      if (!origin) return true;
      try {
        const page = new URL(origin);
        const target = new URL(`${page.protocol}//${hostHeader}`);
        // Another port on this computer is another app, yet browsers send it our
        // cookie and treat it as the same site. So the port has to match too.
        if (page.host === target.host) return true;
        // A reverse proxy may replace the Host header with our own address. Then
        // the page has to be on a hostname the user added.
        return page.hostname !== target.hostname && extraHosts.has(parseHostHeader(page.host));
      } catch {
        return false;
      }
    },
  };
}
