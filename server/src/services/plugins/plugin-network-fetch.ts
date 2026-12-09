// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Upstream fetch for the E4 plugin network proxy (AD-1219,
// desain E4 seksi 2.2, 2.4, 2.5). The route handler owns the
// check order (desain E4 seksi 2.7); this module owns the
// transport once the target is validated:
//
// - one hop per dispatcher call, redirect manual, at most 5
//   redirects, each hop re-validated through the SSRF guard
//   (scheme, credentials, fragment, length, grant origin, DNS
//   plus addresses, pin);
// - response cap 2 MiB (the 2,097,153rd byte ends the read and
//   answers 502 upstream_too_large with the partial body
//   discarded, never returned half);
// - per-request timeout budget (1000-30000 ms, default 15000)
//   shared across the whole redirect chain, never reset per
//   hop; a timeout answers 504 upstream_timeout;
// - response headers filtered (set-cookie and hop-by-hop are
//   dropped), at most 100 headers and 32 KiB total, else 502
//   upstream_too_large;
// - the body is text: binary upstream bodies decode lossy
//   (UTF-8 with replacement characters), never executed, never
//   rendered as HTML, never evaluated as code (AD-14).
//
// The dispatcher is injectable: production uses the pinned
// HTTPS dispatcher below, which connects only to the
// already-validated addresses (no second DNS lookup, SNI and
// TLS verification still use the original hostname); unit and
// live-DB specs inject a stub. There is no test-only SSRF
// bypass in production code.
//
// Deviation note (recorded in the E4 server report): desain E4
// seksi 2.2 names an undici dispatcher with a validated
// lookup. The undici package is not a dependency of the server
// package (it does not resolve from server/ or the worktree
// root), so the production dispatcher is built on node:https
// instead. The binding property is identical: the connection
// goes to a validated address literal with servername set to
// the original hostname, so no second lookup can rebind the
// target. No new dependency was added for this.
//
// Error codes (desain E4 seksi 2.6) 'upstream_error',
// 'upstream_too_large', 'upstream_too_many_redirects', and
// 'upstream_timeout' are E4 envelope codes outside the Fase 1
// catalog in plugins/envelope.ts, so they are cast to
// ApiErrorCode here.

import { request as httpsRequest } from 'node:https';
import { ApiError, type ApiErrorCode } from '../../plugins/envelope.js';
import {
  parseNetworkTarget,
  resolveValidatedAddresses,
  validateGrantedOrigin,
  type DnsLookupFn,
  type NetworkTarget,
} from './plugin-network-guard.js';

export const PLUGIN_NETWORK_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const PLUGIN_NETWORK_MAX_REDIRECTS = 5;
export const PLUGIN_NETWORK_MAX_RESPONSE_HEADERS = 100;
export const PLUGIN_NETWORK_MAX_RESPONSE_HEADER_BYTES = 32 * 1024;
export const PLUGIN_NETWORK_DEFAULT_TIMEOUT_MS = 15000;

// Hop-by-hop headers plus set-cookie: never forwarded from an
// upstream response to a plugin (desain E4 seksi 2.5 butir 3).
const RESPONSE_HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'trailer',
  'upgrade',
  'set-cookie',
]);

const UPSTREAM_ERROR_CODE = 'upstream_error' as ApiErrorCode;
const UPSTREAM_TOO_LARGE_CODE = 'upstream_too_large' as ApiErrorCode;
const UPSTREAM_TOO_MANY_REDIRECTS_CODE = 'upstream_too_many_redirects' as ApiErrorCode;
const UPSTREAM_TIMEOUT_CODE = 'upstream_timeout' as ApiErrorCode;

// An upstream failure that also carries what the fetch had
// already observed, so the route can audit it (desain E4 seksi
// 2.9: status 0 when no status was received yet). The extra
// fields are not part of the wire envelope details.
export class PluginNetworkUpstreamError extends ApiError {
  readonly upstreamStatus: number;
  readonly responseBytes: number;

  constructor(
    statusCode: number,
    code: ApiErrorCode,
    message: string,
    options: { details?: Record<string, unknown>; upstreamStatus?: number; responseBytes?: number },
  ) {
    super(statusCode, code, message, { details: options.details });
    this.name = 'PluginNetworkUpstreamError';
    this.upstreamStatus = options.upstreamStatus ?? 0;
    this.responseBytes = options.responseBytes ?? 0;
  }
}

function upstreamError(message: string, details?: Record<string, unknown>): PluginNetworkUpstreamError {
  return new PluginNetworkUpstreamError(502, UPSTREAM_ERROR_CODE, message, { details });
}

// A guard refusal (SSRF, grant, DNS, or shape) thrown while
// validating a redirect hop (review N2). It carries the same
// status, code, message, and details as the guard error it
// wraps, so the wire answer is unchanged, plus the audit
// context the route needs: the origin of the hop that was
// refused (not the first hop's origin), and the status and
// bytes of the responses already received from the upstream
// before the failure, so a fetch that did reach the upstream
// is audited as a fetch even when the redirect hop fails.
export class PluginNetworkRedirectHopError extends ApiError {
  readonly hopOrigin: string | null;
  readonly lastUpstreamStatus: number;
  readonly lastUpstreamBytes: number;

  constructor(
    cause: ApiError,
    options: { hopOrigin: string | null; lastUpstreamStatus: number; lastUpstreamBytes: number },
  ) {
    super(cause.statusCode, cause.code, cause.message, { details: cause.details });
    this.name = 'PluginNetworkRedirectHopError';
    this.hopOrigin = options.hopOrigin;
    this.lastUpstreamStatus = options.lastUpstreamStatus;
    this.lastUpstreamBytes = options.lastUpstreamBytes;
  }
}

function tooLargeError(upstreamStatus: number, responseBytes: number): PluginNetworkUpstreamError {
  return new PluginNetworkUpstreamError(502, UPSTREAM_TOO_LARGE_CODE, 'The upstream response is too large.', {
    upstreamStatus,
    responseBytes,
  });
}

export interface UpstreamHopRequest {
  // Normalized URL string of this hop.
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  // Milliseconds left in the shared timeout budget.
  timeoutMs: number;
  // Validated addresses for the hop hostname, in order. The
  // dispatcher connects to these literals only.
  addresses: string[];
  hostname: string;
  // Trust anchor for the local TLS spec only (the B1 test
  // server). Production never sets it: with ca unset, Node
  // verifies against its default trust store, so a forged or
  // self-signed upstream certificate still fails.
  ca?: string | Buffer;
}

// The Host header the dispatcher sends upstream (review B1):
// the original hostname, not the validated address literal,
// with :port only when the port is not 443, and with brackets
// when the hostname is an IPv6 literal. The upstream routes
// on the Host header (virtual hosting), while the connection
// itself still goes to the validated address literal with SNI
// and TLS verification against the original hostname.
export function upstreamHostHeader(hostname: string, port: number): string {
  const host = hostname.includes(':') ? `[${hostname}]` : hostname;
  return port === 443 ? host : `${host}:${port}`;
}

export interface UpstreamHopResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export type UpstreamDispatcher = (
  input: UpstreamHopRequest,
) => Promise<UpstreamHopResponse>;

// Production dispatcher: one HTTPS request to a validated
// address literal, with SNI and TLS verification against the
// original hostname, and with the Host header set to the
// original hostname (review B1: without it Node sent the
// address literal as Host, and virtual-hosted upstreams
// misrouted or refused the request). Tries the validated
// addresses in order; every address was already validated by
// the guard, so a fallback never leaves the validated set.
// Never performs a DNS lookup. Enforces the 2 MiB cap while
// streaming so a huge body cannot fill memory before the cap
// is noticed.
export async function pinnedHttpsDispatcher(input: UpstreamHopRequest): Promise<UpstreamHopResponse> {
  const parsed = new URL(input.url);
  const path = `${parsed.pathname}${parsed.search}`;
  const port = parsed.port === '' ? 443 : Number(parsed.port);
  // The dispatcher owns the Host header: any caller-supplied
  // host entry (the route forbids plugin-supplied host
  // headers, but the dispatcher must not trust that) is
  // dropped first, then the original-hostname value is set.
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) {
    if (name.toLowerCase() !== 'host') {
      headers[name] = value;
    }
  }
  headers['host'] = upstreamHostHeader(input.hostname, port);
  let lastError: unknown;
  for (const address of input.addresses) {
    try {
      return await new Promise<UpstreamHopResponse>((resolve, reject) => {
        const req = httpsRequest(
          {
            host: address,
            port,
            path,
            method: input.method,
            headers,
            servername: input.hostname,
            ...(input.ca !== undefined ? { ca: input.ca } : {}),
          },
          (res) => {
            const chunks: Buffer[] = [];
            let total = 0;
            let tooLarge = false;
            res.on('data', (chunk: Buffer) => {
              if (tooLarge) {
                return;
              }
              total += chunk.length;
              if (total > PLUGIN_NETWORK_MAX_RESPONSE_BYTES) {
                tooLarge = true;
                req.destroy();
                reject(tooLargeError(res.statusCode ?? 0, total));
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              if (tooLarge) {
                return;
              }
              const headers: Record<string, string> = {};
              for (const [name, value] of Object.entries(res.headers)) {
                if (typeof value === 'string') {
                  headers[name.toLowerCase()] = value;
                } else if (Array.isArray(value)) {
                  headers[name.toLowerCase()] = value.join(', ');
                }
              }
              resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks) });
            });
            res.on('error', (error) => {
              reject(upstreamError('The upstream connection failed.'));
              void error;
            });
          },
        );
        req.on('error', (error) => {
          reject(upstreamError('The upstream connection failed.'));
          void error;
        });
        req.on('timeout', () => {
          req.destroy();
          reject(upstreamError('The upstream connection failed.'));
        });
        req.setTimeout(input.timeoutMs);
        if (input.body !== undefined) {
          req.write(input.body);
        }
        req.end();
      });
    } catch (error) {
      // A too-large answer is final, not a reason to try the
      // next address: the upstream did answer, and it was too big.
      if (error instanceof PluginNetworkUpstreamError && error.code === UPSTREAM_TOO_LARGE_CODE) {
        throw error;
      }
      lastError = error;
    }
  }
  void lastError;
  throw upstreamError('The upstream host could not be reached.');
}

function filterResponseHeaders(
  headers: Record<string, string>,
  upstreamStatus: number,
): Record<string, string> {
  const kept: Record<string, string> = {};
  let totalBytes = 0;
  let count = 0;
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (RESPONSE_HOP_BY_HOP.has(name) || name.startsWith('proxy-')) {
      continue;
    }
    count += 1;
    totalBytes += Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8');
    if (count > PLUGIN_NETWORK_MAX_RESPONSE_HEADERS || totalBytes > PLUGIN_NETWORK_MAX_RESPONSE_HEADER_BYTES) {
      throw tooLargeError(upstreamStatus, 0);
    }
    kept[name] = value;
  }
  return kept;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) {
      return value;
    }
  }
  return undefined;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export interface PluginNetworkFetchInput {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  // Granted origins of the network.fetch permission, for the
  // re-validation of every redirect hop.
  grantedOrigins: string[];
  dispatcher: UpstreamDispatcher;
  resolveAddresses?: DnsLookupFn;
  // Addresses the caller already resolved and validated for
  // the first hop (the route's SSRF step). The first hop pins
  // to these without a second lookup; redirect hops resolve
  // fresh and validate again.
  initialAddresses?: string[];
}

export interface PluginNetworkFetchResult {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: string;
  responseBytes: number;
}

// Fetch one validated target with manual redirect handling.
// Each hop is re-validated in full (desain E4 seksi 2.4 butir
// 8): shape, grant origin, DNS plus addresses, pin. The
// timeout budget is shared across the chain and never reset
// per hop. Throws ApiError (validation, forbidden,
// ssrf_rejected, upstream_*) on failure.
export async function fetchPluginNetwork(input: PluginNetworkFetchInput): Promise<PluginNetworkFetchResult> {
  const deadline = Date.now() + input.timeoutMs;
  let currentUrl = input.url;
  let method = input.method;
  let body = input.body;
  let headers = input.headers;
  // Responses already received from the upstream before a
  // redirect hop fails (review N2): the last status seen and
  // the bytes received across hops so far. Both stay 0 when
  // the first hop never answered.
  let lastUpstreamStatus = 0;
  let lastUpstreamBytes = 0;

  for (let hop = 0; hop <= PLUGIN_NETWORK_MAX_REDIRECTS; hop += 1) {
    let target: NetworkTarget;
    let addresses: string[];
    // A guard refusal here is always a redirect hop: the
    // route validated the first hop before calling this
    // function. Wrap it so the route can audit the refused
    // hop's own origin and the fetch that reached the
    // upstream, without changing the wire answer.
    let hopOrigin: string | null = null;
    try {
      target = parseNetworkTarget(currentUrl);
      hopOrigin = target.origin;
      validateGrantedOrigin(target.origin, input.grantedOrigins);
      addresses =
        hop === 0 && input.initialAddresses !== undefined
          ? input.initialAddresses
          : await resolveValidatedAddresses(target.hostname, input.resolveAddresses);
    } catch (error) {
      if (error instanceof ApiError) {
        // A shape refusal throws inside the parse, before the
        // origin was assigned above: recover the hop origin
        // best-effort from the raw URL so the audit still
        // names the refused hop. URL.origin never carries
        // credentials, so this is audit-safe. A URL that does
        // not parse at all keeps a null origin.
        if (hopOrigin === null) {
          try {
            hopOrigin = new URL(currentUrl).origin.toLowerCase();
          } catch {
            hopOrigin = null;
          }
        }
        throw new PluginNetworkRedirectHopError(error, {
          hopOrigin,
          lastUpstreamStatus,
          lastUpstreamBytes,
        });
      }
      throw error;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new PluginNetworkUpstreamError(504, UPSTREAM_TIMEOUT_CODE, 'The upstream request timed out.', {});
    }
    let hopResponse: UpstreamHopResponse;
    try {
      hopResponse = await Promise.race([
        input.dispatcher({
          url: target.url,
          method,
          headers,
          body,
          timeoutMs: remainingMs,
          addresses,
          hostname: target.hostname,
        }),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => {
            reject(
              new PluginNetworkUpstreamError(504, UPSTREAM_TIMEOUT_CODE, 'The upstream request timed out.', {}),
            );
          }, remainingMs).unref?.();
        }),
      ]);
    } catch (error) {
      if (error instanceof PluginNetworkUpstreamError) {
        throw error;
      }
      if (error instanceof ApiError) {
        throw error;
      }
      throw upstreamError('The upstream request failed.');
    }
    // The upstream answered this hop: remember what was
    // received before any redirect-hop failure below (review N2).
    lastUpstreamStatus = hopResponse.status;
    lastUpstreamBytes += hopResponse.body.length;
    if (hopResponse.body.length > PLUGIN_NETWORK_MAX_RESPONSE_BYTES) {
      throw tooLargeError(hopResponse.status, hopResponse.body.length);
    }
    const location = headerValue(hopResponse.headers, 'location');
    if (!isRedirectStatus(hopResponse.status) || location === undefined) {
      const keptHeaders = filterResponseHeaders(hopResponse.headers, hopResponse.status);
      return {
        url: target.url,
        status: hopResponse.status,
        headers: keptHeaders,
        body: new TextDecoder('utf-8').decode(hopResponse.body),
        responseBytes: hopResponse.body.length,
      };
    }
    // Redirect: a missing or unparseable location ends the
    // chain as a final 3xx response (desain E4 seksi 2.4 butir
    // 8); the 6th redirect is an error, not a response.
    if (hop === PLUGIN_NETWORK_MAX_REDIRECTS) {
      throw new PluginNetworkUpstreamError(
        502,
        UPSTREAM_TOO_MANY_REDIRECTS_CODE,
        'The upstream redirected too many times.',
        { upstreamStatus: hopResponse.status, responseBytes: 0 },
      );
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, target.url);
    } catch {
      const keptHeaders = filterResponseHeaders(hopResponse.headers, hopResponse.status);
      return {
        url: target.url,
        status: hopResponse.status,
        headers: keptHeaders,
        body: new TextDecoder('utf-8').decode(hopResponse.body),
        responseBytes: hopResponse.body.length,
      };
    }
    // Standard redirect method handling: 303 always becomes
    // GET; 301/302 turn a POST into GET; 307/308 keep the
    // method and body.
    if (hopResponse.status === 303 || ((hopResponse.status === 301 || hopResponse.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      const nextHeaders = { ...headers };
      delete nextHeaders['content-type'];
      delete nextHeaders['content-length'];
      headers = nextHeaders;
    }
    currentUrl = nextUrl.toString();
  }
  // Unreachable: the loop throws on the 6th redirect.
  throw upstreamError('The upstream request failed.');
}
