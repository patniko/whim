/**
 * TLS material for the web remote server.
 *
 * Browsers gate `getUserMedia`, the clipboard API, service workers and PWA
 * install behind a *secure context*. That gate is a property of the page
 * origin, not of the network — an encrypted VPN tunnel does not make an
 * `http://` origin secure as far as the browser is concerned. So anything
 * beyond loopback needs real TLS, which is why 'auto' provisions a
 * self-signed certificate rather than leaving the user on plaintext.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, createPrivateKey, X509Certificate, type KeyObject } from 'crypto';
import { generate as generateCertificate } from 'selfsigned';
import type { WebRemoteTlsMode, WebRemoteTlsState } from '../../shared/ipc-contract';

export interface TlsMaterial {
  cert: string;
  key: string;
  fingerprint: string;
  expiresAt: string;
  /** Subject alternative names the certificate covers. */
  names: string[];
}

export interface TlsResolution {
  material: TlsMaterial | null;
  state: WebRemoteTlsState;
}

const CERT_VALIDITY_DAYS = 825;
/** Regenerate once the cert is inside this window of expiry. */
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;

function fingerprintOf(certPem: string): string {
  const body = certPem
    .replace(/-----BEGIN CERTIFICATE-----/, '')
    .replace(/-----END CERTIFICATE-----/, '')
    .replace(/\s+/g, '');
  const der = Buffer.from(body, 'base64');
  const digest = createHash('sha256').update(der).digest('hex').toUpperCase();
  return (digest.match(/.{2}/g) || []).join(':');
}

function isIpAddress(value: string): boolean {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) return true;
  return value.includes(':');
}

/**
 * Names the certificate must cover: every address we might bind, plus the
 * machine's hostnames and any extra hostnames the user configured for a
 * reverse proxy.
 */
export function certificateNames(addresses: string[], extraHosts: string[] = []): string[] {
  const hostname = os.hostname();
  const short = hostname.split('.')[0];
  const names = new Set<string>([
    'localhost',
    '127.0.0.1',
    '::1',
    hostname,
    short,
    `${short}.local`,
    ...addresses,
    ...extraHosts,
  ]);
  return [...names].filter((name) => name && name !== '0.0.0.0' && name !== '::');
}

async function generateSelfSigned(names: string[]): Promise<TlsMaterial> {
  const altNames = names.map((name) => (
    isIpAddress(name) ? { type: 7 as const, ip: name } : { type: 2 as const, value: name }
  ));

  const pems = await generateCertificate(
    [{ name: 'commonName', value: os.hostname() || 'whim' }],
    {
      notAfterDate: new Date(Date.now() + CERT_VALIDITY_DAYS * 86_400_000),
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    },
  );

  return {
    cert: pems.cert,
    key: pems.private,
    fingerprint: fingerprintOf(pems.cert),
    expiresAt: new Date(Date.now() + CERT_VALIDITY_DAYS * 86_400_000).toISOString(),
    names,
  };
}

interface CachedCert {
  cert: string;
  key: string;
  expiresAt: string;
  names: string[];
}

function readCache(cachePath: string): CachedCert | null {
  try {
    if (!fs.existsSync(cachePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as CachedCert;
    if (!parsed.cert || !parsed.key || !Array.isArray(parsed.names)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCache(cachePath: string, material: TlsMaterial): void {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const payload: CachedCert = {
      cert: material.cert,
      key: material.key,
      expiresAt: material.expiresAt,
      names: material.names,
    };
    fs.writeFileSync(cachePath, JSON.stringify(payload), { mode: 0o600 });
  } catch (err) {
    console.warn('[web-remote] Failed to cache TLS certificate:', err);
  }
}

function cacheIsUsable(cached: CachedCert, names: string[]): boolean {
  const expiry = Date.parse(cached.expiresAt);
  if (!Number.isFinite(expiry) || expiry - Date.now() < RENEW_BEFORE_MS) return false;
  const covered = new Set(cached.names);
  return names.every((name) => covered.has(name));
}

/** Read the user's own certificate. Throws with a message meant for the settings form. */
export function readCustomCertificate(certPath: string, keyPath: string): TlsMaterial {
  const read = (file: string, what: string): string => {
    if (!file) throw new Error(`Enter the path of the ${what} file.`);
    try {
      return fs.readFileSync(file, 'utf-8');
    } catch {
      throw new Error(`whim can't read the ${what} at ${file}.`);
    }
  };
  const cert = read(certPath, 'certificate');
  const key = read(keyPath, 'private key');
  let parsed: X509Certificate;
  try {
    parsed = new X509Certificate(cert);
  } catch {
    throw new Error(`${certPath} is not a certificate in PEM format.`);
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(key);
  } catch {
    throw new Error(`${keyPath} is not a private key in PEM format, or it needs a passphrase.`);
  }
  if (!parsed.checkPrivateKey(privateKey)) throw new Error('This private key does not belong to the certificate.');
  // A chain file starts with this server's own certificate, the only one browsers show.
  return { cert, key, fingerprint: parsed.fingerprint256, expiresAt: parsed.validToDate.toISOString(), names: [] };
}

export interface ResolveTlsOptions {
  mode: WebRemoteTlsMode;
  certPath: string;
  keyPath: string;
  /** Addresses that will be bound, used as certificate SANs in 'auto' mode. */
  addresses: string[];
  extraHosts: string[];
  cachePath: string;
  /**
   * When every bound address is loopback, TLS is optional: localhost is
   * already a secure context, so we don't force a cert warning on the user.
   */
  loopbackOnly: boolean;
}

export async function resolveTls(options: ResolveTlsOptions): Promise<TlsResolution> {
  if (options.mode === 'custom') {
    try {
      const material = readCustomCertificate(options.certPath, options.keyPath);
      return {
        material,
        state: { mode: 'custom', active: true, fingerprint: material.fingerprint, expiresAt: material.expiresAt, error: null },
      };
    } catch (err) {
      return {
        material: null,
        state: { mode: 'custom', active: false, fingerprint: null, expiresAt: null, error: (err as Error).message },
      };
    }
  }

  // 'auto': loopback-only deployments stay on plain HTTP, since http://localhost
  // is already a secure context and a self-signed cert would only add friction.
  if (options.loopbackOnly) {
    return {
      material: null,
      state: { mode: 'auto', active: false, fingerprint: null, expiresAt: null, error: null },
    };
  }

  try {
    const names = certificateNames(options.addresses, options.extraHosts);
    const cached = readCache(options.cachePath);
    let material: TlsMaterial;

    if (cached && cacheIsUsable(cached, names)) {
      material = {
        cert: cached.cert,
        key: cached.key,
        fingerprint: fingerprintOf(cached.cert),
        expiresAt: cached.expiresAt,
        names: cached.names,
      };
    } else {
      // Union with the cached names so a certificate doesn't lose coverage of
      // an interface that merely happens to be down at generation time.
      const union = [...new Set([...(cached?.names ?? []), ...names])];
      material = await generateSelfSigned(union);
      writeCache(options.cachePath, material);
    }

    return {
      material,
      state: {
        mode: 'auto',
        active: true,
        fingerprint: material.fingerprint,
        expiresAt: material.expiresAt,
        error: null,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      material: null,
      state: { mode: 'auto', active: false, fingerprint: null, expiresAt: null, error: message },
    };
  }
}
