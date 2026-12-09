// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// SSRF guard for the E4 plugin network proxy (AD-1219, desain E4
// seksi 2.4). Pure validation plus a DNS resolver that validates
// every address it returns. Nothing in this module sends a byte
// to an upstream: it only decides whether a target may be
// fetched, and which already-validated addresses the fetch may
// connect to.
//
// Rules, in order (desain E4 seksi 2.4):
// 1. Parse with new URL; relative URLs fail.
// 2. Scheme https only.
// 3. No credentials and no fragment in the URL.
// 4. URL at most 2048 characters.
// 5. Origin must equal exactly one grant origin from the
//    network.fetch permission (target === grant, broker.ts
//    pathIsWithin for scope network-origins). No prefix, no
//    wildcard, no implicit subdomain. There is no separate
//    global allowlist in E4.
// 6. Resolve the hostname to ALL addresses (A and AAAA). The
//    whole request is refused when ANY address is non-global:
//    loopback, RFC 1918 private, ULA, link-local (including the
//    169.254.169.254 metadata address), 0.0.0.0/8, CGNAT
//    100.64.0.0/10, documentation ranges, multicast,
//    unspecified, 240.0.0.0/4, and the translator and
//    benchmarking ranges added by the E4 review fix (review
//    N1): 6to4 2002::/16, Teredo 2001::/32, NAT64 64:ff9b::/96
//    and 64:ff9b:1::/48, benchmarking 198.18.0.0/15 and
//    2001:2::/48, site-local fec0::/10. A mixed answer (one
//    global plus one private) is refused whole: that is the
//    classic DNS rebinding pattern.
// 7. The fetch connects only to the validated addresses (pin):
//    the dispatcher receives them and never performs a second
//    DNS lookup (plugin-network-fetch.ts).
//
// Error codes (desain E4 seksi 2.6): shape failures answer 400
// validation_failed; an origin outside the grant answers 403
// forbidden with details.reason origin_not_granted; a
// non-global address answers 403 ssrf_rejected; a DNS failure
// answers 502 upstream_error with details.reason dns_failed.
// 'ssrf_rejected' and the upstream_* codes are E4 envelope
// codes from desain E4 seksi 2.6, outside the Fase 1 catalog in
// plugins/envelope.ts, so they are cast to ApiErrorCode here.

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ApiError, type ApiErrorCode } from '../../plugins/envelope.js';

export const PLUGIN_NETWORK_MAX_URL_CHARS = 2048;

export interface NetworkTarget {
  // Normalized URL string (new URL serialization).
  url: string;
  // Origin (protocol + host + port, lowercase) for the grant check.
  origin: string;
  hostname: string;
}

const SSRF_CODE = 'ssrf_rejected' as ApiErrorCode;
const UPSTREAM_ERROR_CODE = 'upstream_error' as ApiErrorCode;

function ssrfError(reason: 'non_global_address' | 'mixed_addresses'): ApiError {
  return new ApiError(403, SSRF_CODE, 'The fetch target is not a public address.', {
    details: { reason },
  });
}

function dnsFailedError(): ApiError {
  return new ApiError(502, UPSTREAM_ERROR_CODE, 'The upstream host could not be resolved.', {
    details: { reason: 'dns_failed' },
  });
}

// Parse and shape-check a fetch URL (guard steps 1-4). No grant
// or DNS is involved here, so this runs before any plugin row
// is read (desain E4 seksi 2.7 butir 2).
export function parseNetworkTarget(urlValue: unknown): NetworkTarget {
  if (typeof urlValue !== 'string' || urlValue === '') {
    throw ApiError.validation('The url field is required.', { field: 'url' });
  }
  if (urlValue.length > PLUGIN_NETWORK_MAX_URL_CHARS) {
    throw ApiError.validation('The url is too long.', {
      field: 'url',
      reason: 'url_too_long',
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(urlValue);
  } catch {
    throw ApiError.validation('The url is not valid.', { field: 'url' });
  }
  if (parsed.protocol !== 'https:') {
    throw ApiError.validation('Only plain HTTPS URLs are allowed.', {
      field: 'url',
      reason: 'scheme_not_allowed',
    });
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw ApiError.validation('Credentials in the url are not allowed.', {
      field: 'url',
      reason: 'credentials_not_allowed',
    });
  }
  if (parsed.hash !== '') {
    throw ApiError.validation('A fragment in the url is not allowed.', {
      field: 'url',
      reason: 'fragment_not_allowed',
    });
  }
  return {
    url: parsed.toString(),
    origin: parsed.origin.toLowerCase(),
    // Node keeps IPv6 brackets in URL.hostname; the resolver
    // and the IP checks need the bare literal.
    hostname: parsed.hostname.replace(/^\[(.*)\]$/, '$1'),
  };
}

// Grant check (guard step 5): exact origin equality against
// the granted origins of the network.fetch permission. A miss
// is a permission refusal, not an SSRF refusal, and does not
// count toward the probing bucket (desain E4 seksi 2.7 butir 7).
export function validateGrantedOrigin(origin: string, grantedOrigins: string[]): void {
  for (const grant of grantedOrigins) {
    if (grant === origin) {
      return;
    }
  }
  throw new ApiError(403, 'forbidden', 'The origin is not granted for this plugin.', {
    details: { reason: 'origin_not_granted' },
  });
}

// --- Address classification (guard step 6) ---

// Parse an IP literal into bytes. Returns null when the text
// is not a valid IPv4 or IPv6 literal.
export function parseIpBytes(value: string): number[] | null {
  const family = isIP(value);
  if (family === 4) {
    return value.split('.').map((part) => Number(part));
  }
  if (family !== 6) {
    return null;
  }
  // Strip a zone id (fe80::1%eth0): a zoned literal never
  // counts as a global address.
  const bare = value.split('%')[0] as string;
  const halves = bare.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] === '' ? [] : (halves[0] as string).split(':');
  const tail = halves.length === 2 ? (halves[1] === '' ? [] : (halves[1] as string).split(':')) : [];
  if (halves.length === 1 && head.length !== 8) {
    return null;
  }
  if (head.length + tail.length > 8) {
    return null;
  }
  const groups: number[] = [];
  for (const part of head) {
    const n = Number.parseInt(part, 16);
    if (!/^[0-9a-fA-F]{1,4}$/.test(part) || Number.isNaN(n)) {
      return null;
    }
    groups.push(n);
  }
  const missing = 8 - head.length - tail.length;
  for (let i = 0; i < missing; i += 1) {
    groups.push(0);
  }
  for (const part of tail) {
    const n = Number.parseInt(part, 16);
    if (!/^[0-9a-fA-F]{1,4}$/.test(part) || Number.isNaN(n)) {
      return null;
    }
    groups.push(n);
  }
  const bytes: number[] = [];
  for (const group of groups) {
    bytes.push((group >> 8) & 0xff, group & 0xff);
  }
  return bytes;
}

function isGlobalIpv4Bytes(b: number[]): boolean {
  const [a, c] = [b[0] as number, b[1] as number];
  if (a === 0) return false; // 0.0.0.0/8 (this host) and 0.0.0.0 unspecified
  if (a === 10) return false; // RFC 1918
  if (a === 127) return false; // loopback
  if (a === 169 && c === 254) return false; // link-local, incl. 169.254.169.254
  if (a === 172 && c >= 16 && c <= 31) return false; // RFC 1918
  if (a === 192 && c === 0 && b[2] === 0) return false; // 192.0.0.0/24 documentation
  if (a === 192 && c === 0 && b[2] === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && c === 168) return false; // RFC 1918
  if (a === 198 && c === 51 && b[2] === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && c === 0 && b[2] === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a === 100 && c >= 64 && c <= 127) return false; // CGNAT 100.64.0.0/10
  if (a === 198 && (c === 18 || c === 19)) return false; // benchmarking 198.18.0.0/15 (review N1)
  if (a >= 224 && a <= 239) return false; // multicast
  if (a >= 240) return false; // 240.0.0.0/4 reserved
  return true;
}

function isGlobalIpv6Bytes(b: number[]): boolean {
  // IPv4-mapped IPv6 (::ffff:a.b.c.d): judge the embedded IPv4.
  if (
    b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 0 && b[4] === 0 &&
    b[5] === 0xffff
  ) {
    return isGlobalIpv4Bytes([b[12] as number, b[13] as number, b[14] as number, b[15] as number]);
  }
  // IPv4-compatible / translation prefixes that embed IPv4 are
  // not global unicast for this guard.
  if (b.slice(0, 12).every((byte) => byte === 0)) {
    return false; // :: unspecified and ::1 loopback
  }
  if ((b[0] as number) === 0xfc || (b[0] as number) === 0xfd) return false; // ULA fc00::/7
  if ((b[0] as number) === 0xfe && ((b[1] as number) & 0xc0) === 0x80) return false; // fe80::/10 link-local
  if ((b[0] as number) === 0xfe && ((b[1] as number) & 0xc0) === 0xc0) return false; // fec0::/10 site-local (review N1)
  if ((b[0] as number) === 0xff) return false; // multicast ff00::/8
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false; // 2001:db8::/32 documentation
  if (b[0] === 0x20 && b[1] === 0x02) return false; // 6to4 2002::/16 (review N1)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return false; // Teredo 2001::/32 (review N1)
  // NAT64 well-known prefix 64:ff9b::/96 and local-use prefix
  // 64:ff9b:1::/48 (review N1): both embed an IPv4 address
  // behind a translator, so neither is global unicast here.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    // 64:ff9b::/96 fixes bytes 0-11; bytes 12-15 are the
    // embedded IPv4, so only bytes 4-11 must be zero here.
    if (b.slice(4, 12).every((byte) => byte === 0)) return false; // 64:ff9b::/96
    if (b[4] === 0x00 && b[5] === 0x01) return false; // 64:ff9b:1::/48
  }
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x02 && b[4] === 0x00 && b[5] === 0x00) {
    return false; // benchmarking 2001:2::/48 (review N1)
  }
  return true;
}

// True only for a global unicast address. An unparseable
// literal is not global (fail closed).
export function isGlobalIpAddress(value: string): boolean {
  const bytes = parseIpBytes(value);
  if (bytes === null) {
    return false;
  }
  return bytes.length === 4 ? isGlobalIpv4Bytes(bytes) : isGlobalIpv6Bytes(bytes);
}

// Validate a resolved address set (guard step 6). Throws
// ssrf_rejected when any address is non-global; a set that
// mixes global and non-global addresses is refused whole with
// reason mixed_addresses, an all-non-global set with reason
// non_global_address. An empty set is a DNS failure, not an
// SSRF refusal.
export function validateResolvedAddresses(addresses: string[]): void {
  if (addresses.length === 0) {
    throw dnsFailedError();
  }
  let globalCount = 0;
  for (const address of addresses) {
    if (isGlobalIpAddress(address)) {
      globalCount += 1;
    }
  }
  if (globalCount === addresses.length) {
    return;
  }
  throw ssrfError(globalCount > 0 ? 'mixed_addresses' : 'non_global_address');
}

export type DnsLookupFn = (hostname: string) => Promise<string[]>;

export function defaultDnsLookup(hostname: string): Promise<string[]> {
  return dnsLookup(hostname, { all: true, verbatim: true }).then((entries) =>
    entries.map((entry) => entry.address),
  );
}

// Resolve a hostname to all its addresses and validate every
// one (guard step 6). A literal IP hostname is validated
// directly with the same rules. A DNS failure answers 502
// upstream_error, not 403: an unresolvable host is a dead
// upstream, not probing.
export async function resolveValidatedAddresses(
  hostname: string,
  lookup: DnsLookupFn = defaultDnsLookup,
): Promise<string[]> {
  if (isIP(hostname) !== 0) {
    validateResolvedAddresses([hostname]);
    return [hostname];
  }
  let addresses: string[];
  try {
    addresses = await lookup(hostname);
  } catch {
    throw dnsFailedError();
  }
  validateResolvedAddresses(addresses);
  return addresses;
}

// Full target validation for one fetch hop (guard steps 1-6
// without the grant step, which needs the host-state row the
// caller already loaded): parse the URL, resolve the hostname,
// validate every address. Returns the parsed target plus the
// validated addresses the dispatcher must pin to.
export async function validatePluginFetchTarget(
  urlValue: string,
  lookup: DnsLookupFn = defaultDnsLookup,
): Promise<{ target: NetworkTarget; addresses: string[] }> {
  const target = parseNetworkTarget(urlValue);
  const addresses = await resolveValidatedAddresses(target.hostname, lookup);
  return { target, addresses };
}
