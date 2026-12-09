// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Route tests for the E4 plugin network proxy (desain E4 seksi
// 2 and 11, draf AD-1219): POST /api/plugins/network/fetch
// with the SSRF guard, the p3 gate, the kill switch, the
// plugin_proxy:* meter (60/min per plugin, 240/min per
// workspace, probing 10/min, egress 20/80 MiB/min), the 2 MiB
// response cap, and the plugin_proxy_fetch /
// plugin_proxy_ssrf_rejected audit events.
//
// Unit section (always runs, no database): the SSRF guard pure
// functions, the phase helper, the pinned constants, the fetch
// module with a stub dispatcher (redirects, cap, timeout,
// header filtering), and the no-database wiring (401 without a
// session, 503 service_unavailable with a session and no
// database).
//
// Database tests run only when PLUGINS_NETWORK_DATABASE_URL is
// set; they seed users plus one workspace plus plugin rows and
// host-state slices and exercise the route through a standalone
// Fastify app with the frozen auth hooks (the
// plugins-storage-routes.spec pattern). The upstream is always
// a stub dispatcher: no test performs a real egress fetch. The
// stub DNS resolver maps the .invalid fixture hostnames to
// fixed global addresses, so the guard runs its full path
// without network. Example:
//   PLUGINS_NETWORK_DATABASE_URL=<redacted>
//
// The suite is order-sensitive by design: the rate-limit
// windows are advanced with a fake auth clock between the
// meter-sensitive groups (61 seconds per advance), so each
// group starts in a fresh fixed window. The kill-switch and
// phase tests restore phase p3 with the switch off at the end.
// The one-shot database is dropped in afterAll, so no test
// data survives the run.

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import Fastify, { LogController, type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import {
  defaultVerifyOrigin,
  readCsrfTokenHeader,
  registerAuthHooks,
  type SessionPrincipal,
  type VerifySessionFn,
} from '../src/middleware/auth-hook.js';
import { registerErrorHandling } from '../src/plugins/error-handler.js';
import { registerRequestId, requestIdFromHeaders } from '../src/plugins/request-id.js';
import { createAuthContext } from '../src/auth/context.js';
import { DrizzleAuthStore } from '../src/auth/store.js';
import { buildApp } from '../src/app.js';
import type { ServerConfig } from '../src/config.js';
import {
  auditEvents,
  createDb,
  pluginControl,
  pluginHostState,
  pluginInstalls,
  users,
  workspaceMembers,
  workspaces,
  type Database,
} from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { createDrizzleWorkspaceIdentityResolver } from '../src/services/workspace/reconcile-index-pg.js';
import { createPluginMeter } from '../src/middleware/plugin-meter.js';
import { isPhaseAtLeastP3, registerPluginStorageRoutes } from '../src/routes/plugins-storage.js';
import {
  PLUGIN_NETWORK_FETCH_BODY_LIMIT_BYTES,
  PLUGIN_NETWORK_FETCH_PATH,
  PLUGIN_NETWORK_MAX_CONCURRENT_GLOBAL,
  PLUGIN_NETWORK_MAX_CONCURRENT_PER_PLUGIN,
  PLUGIN_NETWORK_MAX_HEADER_VALUE_BYTES,
  PLUGIN_NETWORK_MAX_REQUEST_BODY_BYTES,
  registerPluginNetworkRoutes,
} from '../src/routes/plugins-network.js';
import {
  isGlobalIpAddress,
  parseNetworkTarget,
  resolveValidatedAddresses,
  validateGrantedOrigin,
  validateResolvedAddresses,
} from '../src/services/plugins/plugin-network-guard.js';
import {
  fetchPluginNetwork,
  PluginNetworkRedirectHopError,
  PLUGIN_NETWORK_MAX_REDIRECTS,
  PLUGIN_NETWORK_MAX_RESPONSE_BYTES,
  type UpstreamDispatcher,
  type UpstreamHopResponse,
} from '../src/services/plugins/plugin-network-fetch.js';

const TEST_DATABASE_URL = process.env.PLUGINS_NETWORK_DATABASE_URL ?? '';
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEST_ORIGIN = 'https://app.example.invalid';
const VERSION = '1.0.0';
const CONTENT_HASH = 'a'.repeat(64);
const WORKSPACE_OPAQUE_ID = 'ws-opaque-1';
const GRANTED_ORIGINS = ['https://api.example.invalid', 'https://cdn.example.invalid'];

let adminId = '';
let userId = '';
let otherUserId = '';
let workspaceId = '';
let db: Database;
let closeDb: () => Promise<void>;
let app: FastifyInstance | undefined;

// Fake auth clock: the proxy helpers take nowMs from the auth
// context clock, so advancing this clock moves every bucket to
// a fresh fixed window. Real time (Date.now) is still used for
// audit durationMs.
let clockNowMs = Date.now();
function advanceClock(ms: number): void {
  clockNowMs += ms;
}

const ADMIN_PRINCIPAL: SessionPrincipal = { userId: '', role: 'admin', sessionId: 'admin-session' };
const USER_PRINCIPAL: SessionPrincipal = { userId: '', role: 'user', sessionId: 'good-session' };
const OTHER_PRINCIPAL: SessionPrincipal = { userId: '', role: 'user', sessionId: 'other-session' };

const verifySession: VerifySessionFn = async ({ sessionId }) => {
  if (sessionId === 'admin-session') return { ...ADMIN_PRINCIPAL, userId: adminId };
  if (sessionId === 'good-session') return { ...USER_PRINCIPAL, userId: userId };
  if (sessionId === 'other-session') return { ...OTHER_PRINCIPAL, userId: otherUserId };
  return null;
};

async function ensureDatabaseExists(databaseUrl: string): Promise<void> {
  const parsed = new URL(databaseUrl);
  const dbName = parsed.pathname.replace(/^\//, '');
  if (!DB_NAME_PATTERN.test(dbName)) {
    throw new Error('Test database name must be a plain identifier.');
  }
  const maintenance = new URL(databaseUrl);
  maintenance.pathname = '/postgres';
  const admin = new Pool({ connectionString: maintenance.toString(), max: 1 });
  try {
    const found = await admin.query('select 1 as one from pg_database where datname = $1', [dbName]);
    if (found.rows.length === 0) {
      await admin.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await admin.end();
  }
}

async function dropDatabase(databaseUrl: string): Promise<void> {
  const parsed = new URL(databaseUrl);
  const dbName = parsed.pathname.replace(/^\//, '');
  if (!DB_NAME_PATTERN.test(dbName)) {
    throw new Error('Test database name must be a plain identifier.');
  }
  const maintenance = new URL(databaseUrl);
  maintenance.pathname = '/postgres';
  const admin = new Pool({ connectionString: maintenance.toString(), max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
  } finally {
    await admin.end();
  }
}

// --- Stub upstream -------------------------------------------------------

interface StubCall {
  url: string;
  method: string;
  addresses: string[];
  hostname: string;
}

const stubCalls: StubCall[] = [];
let blockGate: Promise<void> | null = null;
let blockGateResolve: (() => void) | null = null;

function armBlockGate(): void {
  blockGate = new Promise<void>((resolve) => {
    blockGateResolve = resolve;
  });
}

function releaseBlockGate(): void {
  blockGateResolve?.();
  blockGate = null;
  blockGateResolve = null;
}

function stubBody(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function stubResponse(status: number, body: string | Uint8Array, headers: Record<string, string> = {}): UpstreamHopResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? stubBody(body) : body,
  };
}

// The stub dispatcher: canned responses by URL, no real egress.
// It records every call (for "no fetch happened" assertions)
// and the addresses it was handed (for the pin assertion).
const stubDispatcher: UpstreamDispatcher = async (input) => {
  stubCalls.push({
    url: input.url,
    method: input.method,
    addresses: [...input.addresses],
    hostname: input.hostname,
  });
  const url = new URL(input.url);
  const path = url.pathname;
  if (path === '/start') {
    return stubResponse(302, '', { location: 'https://cdn.example.invalid/final' });
  }
  if (path === '/final') {
    return stubResponse(200, '{"final":true}');
  }
  if (path === '/to-private') {
    return stubResponse(302, '', { location: 'https://127.0.0.1/x' });
  }
  if (path === '/to-other') {
    return stubResponse(302, '', { location: 'https://other.example.invalid/x' });
  }
  if (path === '/to-missing') {
    return stubResponse(302, '', { location: 'https://missing.example.invalid/x' });
  }
  if (path === '/to-http') {
    return stubResponse(302, '', { location: 'http://api.example.invalid/x' });
  }
  if (path.startsWith('/loop-')) {
    const n = Number(path.slice('/loop-'.length));
    return stubResponse(302, '', { location: `https://api.example.invalid/loop-${n + 1}` });
  }
  if (path === '/big') {
    return stubResponse(200, new Uint8Array(PLUGIN_NETWORK_MAX_RESPONSE_BYTES + 1));
  }
  if (path === '/exact') {
    return stubResponse(200, new Uint8Array(PLUGIN_NETWORK_MAX_RESPONSE_BYTES));
  }
  if (path === '/slow') {
    return new Promise<UpstreamHopResponse>(() => {});
  }
  if (path === '/block') {
    if (blockGate !== null) {
      await blockGate;
    }
    return stubResponse(200, '{"blocked":true}');
  }
  if (path === '/cookies') {
    return stubResponse(200, '{"ok":true}', {
      'set-cookie': 'session=abc; Path=/',
      'x-ok': 'yes',
    });
  }
  if (path === '/not-found') {
    return stubResponse(404, '{"missing":true}');
  }
  return stubResponse(200, '{"ok":true}');
};

// The stub DNS resolver: fixture hostnames map to fixed global
// addresses; mixed and private fixtures map as named.
async function stubResolve(hostname: string): Promise<string[]> {
  switch (hostname) {
    case 'api.example.invalid':
      return ['93.184.216.34'];
    case 'cdn.example.invalid':
      return ['142.250.80.46'];
    case 'other.example.invalid':
      return ['142.250.80.46'];
    case 'mixed.example.invalid':
      return ['93.184.216.34', '10.0.0.5'];
    case 'private.example.invalid':
      return ['10.0.0.5'];
    default:
      throw new Error(`ENOTFOUND ${hostname}`);
  }
}

async function setup(dbHandle: Database | null): Promise<FastifyInstance> {
  const instance = Fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: (request) => requestIdFromHeaders(request.headers),
  });
  registerRequestId(instance);
  registerErrorHandling(instance, { version: 'test' });
  registerAuthHooks(instance, {
    verifySession,
    verifyCsrf: async (request) => readCsrfTokenHeader(request) === 'good-csrf',
    verifyOrigin: defaultVerifyOrigin,
    canonicalOrigin: TEST_ORIGIN,
  });
  const resolveIdentity =
    dbHandle === null ? undefined : createDrizzleWorkspaceIdentityResolver(dbHandle);
  const auth =
    dbHandle === null
      ? undefined
      : createAuthContext({
          store: new DrizzleAuthStore(dbHandle),
          authSecret: 'test-only-auth-secret-for-e4-spec',
          clock: () => clockNowMs,
        });
  // Storage routes are registered too, so the N4 separation
  // test can spend the meter budget without touching proxy.
  await registerPluginStorageRoutes(instance, {
    db: dbHandle,
    resolveIdentity,
    meter: createPluginMeter({ auth, resolveIdentity }),
  });
  await registerPluginNetworkRoutes(instance, {
    db: dbHandle,
    resolveIdentity,
    auth,
    fetchUpstream: stubDispatcher,
    resolveAddresses: stubResolve,
  });
  await instance.ready();
  app = instance;
  return instance;
}

function authHeaders(sessionId: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    cookie: `notegen_session=${sessionId}`,
    origin: TEST_ORIGIN,
    'x-csrf-token': 'good-csrf',
    'content-type': 'application/json',
    ...extra,
  };
}

function noBodyHeaders(sessionId: string): Record<string, string> {
  const headers = authHeaders(sessionId);
  delete headers['content-type'];
  return headers;
}

function errorOf(response: LightMyRequestResponse): { code: string; details: Record<string, unknown> } {
  const body = response.json() as { ok: boolean; error: { code: string; details: Record<string, unknown> } };
  expect(body.ok).toBe(false);
  return body.error;
}

function dataOf<T>(response: LightMyRequestResponse): T {
  const body = response.json() as { ok: boolean; data: T };
  expect(body.ok).toBe(true);
  return body.data;
}

describe('SSRF guard pure functions', () => {
  it('parses an https URL and lowercases its origin', () => {
    const target = parseNetworkTarget('https://API.Example.com:443/v1/notes?x=1');
    expect(target.origin).toBe('https://api.example.com');
    expect(target.hostname).toBe('api.example.com');
  });

  it('rejects http, credentials, fragments, relative URLs, and over-long URLs with 400', () => {
    for (const bad of [
      'http://api.example.invalid/x',
      'https://user:pass@api.example.invalid/x',
      'https://api.example.invalid/x#frag',
      '/relative/path',
      `https://api.example.invalid/${'a'.repeat(2048)}`,
    ]) {
      let code = '';
      try {
        parseNetworkTarget(bad);
      } catch (error) {
        code = (error as { code?: unknown }).code as string;
      }
      expect(code).toBe('validation_failed');
    }
  });

  it('accepts an origin that equals a grant exactly and rejects prefixes and subdomains', () => {
    expect(() => validateGrantedOrigin('https://api.example.invalid', GRANTED_ORIGINS)).not.toThrow();
    for (const bad of [
      'https://api.example.invalid.evil.invalid',
      'https://api.example.invalid/v1',
      'https://sub.api.example.invalid',
      'https://api.example.inval',
    ]) {
      let code = '';
      try {
        validateGrantedOrigin(bad, GRANTED_ORIGINS);
      } catch (error) {
        code = (error as { code?: unknown }).code as string;
      }
      expect(code).toBe('forbidden');
    }
  });

  it('classifies loopback, private, ULA, link-local, CGNAT, documentation, multicast, and reserved addresses as non-global', () => {
    for (const ip of [
      '127.0.0.1',
      '127.9.8.7',
      '10.0.0.5',
      '172.16.0.9',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '0.0.0.0',
      '100.64.0.1',
      '192.0.2.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.5',
    ]) {
      expect(isGlobalIpAddress(ip)).toBe(false);
    }
  });

  it('classifies ordinary public IPv4 and IPv6 addresses as global', () => {
    for (const ip of ['93.184.216.34', '142.250.80.46', '8.8.8.8', '1.1.1.1', '2001:4860:4860::8888', '2606:4700:4700::1111']) {
      expect(isGlobalIpAddress(ip)).toBe(true);
    }
  });

  it('classifies the translator and benchmarking ranges added by review N1 as non-global', () => {
    for (const ip of [
      '2002:0a00:0001::1',
      '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
      '64:ff9b::a9fe:0001',
      '64:ff9b:1::a9fe:0001',
      '198.18.0.1',
      '198.19.0.1',
      'fec0::1',
      '2001:2::1',
    ]) {
      expect(isGlobalIpAddress(ip)).toBe(false);
    }
  });

  it('refuses a mixed address set whole and an all-private set, and accepts an all-global set', () => {
    for (const bad of [
      ['93.184.216.34', '10.0.0.5'],
      ['10.0.0.5'],
    ]) {
      let code = '';
      try {
        validateResolvedAddresses(bad);
      } catch (error) {
        code = (error as { code?: unknown }).code as string;
      }
      expect(code).toBe('ssrf_rejected');
    }
    expect(() => validateResolvedAddresses(['93.184.216.34', '142.250.80.46'])).not.toThrow();
  });

  it('answers a DNS failure with 502 upstream_error, not 403', async () => {
    await expect(
      resolveValidatedAddresses('missing.example.invalid', stubResolve),
    ).rejects.toThrow(/could not be resolved/i);
  });

  it('validates a literal IP directly and refuses a private literal', async () => {
    await expect(resolveValidatedAddresses('93.184.216.34', stubResolve)).resolves.toEqual([
      '93.184.216.34',
    ]);
    await expect(resolveValidatedAddresses('127.0.0.1', stubResolve)).rejects.toThrow(/not a public/i);
  });
});

describe('isPhaseAtLeastP3 and proxy constants', () => {
  it('treats off, p1, and p2 as below p3, p3 as at least p3, and unknown phases as closed', () => {
    expect(isPhaseAtLeastP3('off')).toBe(false);
    expect(isPhaseAtLeastP3('p1')).toBe(false);
    expect(isPhaseAtLeastP3('p2')).toBe(false);
    expect(isPhaseAtLeastP3('p3')).toBe(true);
    expect(isPhaseAtLeastP3('')).toBe(false);
    expect(isPhaseAtLeastP3('P3')).toBe(false);
  });

  it('pins the proxy limits to the design values', () => {
    expect(PLUGIN_NETWORK_MAX_RESPONSE_BYTES).toBe(2 * 1024 * 1024);
    expect(PLUGIN_NETWORK_MAX_REQUEST_BODY_BYTES).toBe(2 * 1024 * 1024);
    expect(PLUGIN_NETWORK_FETCH_BODY_LIMIT_BYTES).toBe(4 * 1024 * 1024);
    expect(PLUGIN_NETWORK_MAX_HEADER_VALUE_BYTES).toBe(8 * 1024);
    expect(PLUGIN_NETWORK_MAX_REDIRECTS).toBe(5);
    expect(PLUGIN_NETWORK_MAX_CONCURRENT_PER_PLUGIN).toBe(4);
    expect(PLUGIN_NETWORK_MAX_CONCURRENT_GLOBAL).toBe(16);
  });
});

describe('fetchPluginNetwork with a stub dispatcher', () => {
  const grants = GRANTED_ORIGINS;
  const dispatcher: UpstreamDispatcher = stubDispatcher;

  it('follows a valid redirect and returns the final URL', async () => {
    const result = await fetchPluginNetwork({
      url: 'https://api.example.invalid/start',
      method: 'GET',
      headers: {},
      timeoutMs: 5000,
      grantedOrigins: grants,
      dispatcher,
      resolveAddresses: stubResolve,
    });
    expect(result.url).toBe('https://cdn.example.invalid/final');
    expect(result.status).toBe(200);
    expect(result.body).toBe('{"final":true}');
    expect(result.responseBytes).toBe('{"final":true}'.length);
  });

  it('refuses a redirect to a private address with ssrf_rejected', async () => {
    await expect(
      fetchPluginNetwork({
        url: 'https://api.example.invalid/to-private',
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        grantedOrigins: ['https://api.example.invalid', 'https://127.0.0.1'],
        dispatcher,
        resolveAddresses: stubResolve,
      }),
    ).rejects.toThrow(/not a public/i);
  });

  it('refuses a redirect outside the grant with forbidden origin_not_granted', async () => {
    await expect(
      fetchPluginNetwork({
        url: 'https://api.example.invalid/to-other',
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        grantedOrigins: grants,
        dispatcher,
        resolveAddresses: stubResolve,
      }),
    ).rejects.toThrow(/not granted/i);
  });

  it('carries the refused redirect hop origin and the reached-upstream status on an SSRF redirect refusal (review N2)', async () => {
    let caught: unknown;
    try {
      await fetchPluginNetwork({
        url: 'https://api.example.invalid/to-private',
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        grantedOrigins: ['https://api.example.invalid', 'https://127.0.0.1'],
        dispatcher,
        resolveAddresses: stubResolve,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PluginNetworkRedirectHopError);
    const hopError = caught as PluginNetworkRedirectHopError;
    expect((hopError.code as string)).toBe('ssrf_rejected');
    // The refused hop, not the first hop.
    expect(hopError.hopOrigin).toBe('https://127.0.0.1');
    // The first hop answered 302 before the redirect failed.
    expect(hopError.lastUpstreamStatus).toBe(302);
  });

  it('carries the refused redirect hop origin on a DNS failure after the upstream was reached (review N2)', async () => {
    let caught: unknown;
    try {
      await fetchPluginNetwork({
        url: 'https://api.example.invalid/to-missing',
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        grantedOrigins: [...grants, 'https://missing.example.invalid'],
        dispatcher,
        resolveAddresses: stubResolve,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PluginNetworkRedirectHopError);
    const hopError = caught as PluginNetworkRedirectHopError;
    expect((hopError.code as string)).toBe('upstream_error');
    expect(hopError.hopOrigin).toBe('https://missing.example.invalid');
    expect(hopError.lastUpstreamStatus).toBe(302);
  });

  it('carries the refused redirect hop origin on a shape failure after the upstream was reached (review N2)', async () => {
    let caught: unknown;
    try {
      await fetchPluginNetwork({
        url: 'https://api.example.invalid/to-http',
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        grantedOrigins: grants,
        dispatcher,
        resolveAddresses: stubResolve,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PluginNetworkRedirectHopError);
    const hopError = caught as PluginNetworkRedirectHopError;
    expect(hopError.code).toBe('validation_failed');
    expect(hopError.hopOrigin).toBe('http://api.example.invalid');
    expect(hopError.lastUpstreamStatus).toBe(302);
  });

  it('answers the 6th redirect with 502 upstream_too_many_redirects', async () => {
    await expect(
      fetchPluginNetwork({
        url: 'https://api.example.invalid/loop-0',
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        grantedOrigins: grants,
        dispatcher,
        resolveAddresses: stubResolve,
      }),
    ).rejects.toThrow(/too many times/i);
  });

  it('answers a response over 2 MiB with 502 upstream_too_large and no partial body', async () => {
    await expect(
      fetchPluginNetwork({
        url: 'https://api.example.invalid/big',
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        grantedOrigins: grants,
        dispatcher,
        resolveAddresses: stubResolve,
      }),
    ).rejects.toThrow(/too large/i);
  });

  it('accepts a response of exactly 2 MiB', async () => {
    const result = await fetchPluginNetwork({
      url: 'https://api.example.invalid/exact',
      method: 'GET',
      headers: {},
      timeoutMs: 5000,
      grantedOrigins: grants,
      dispatcher,
      resolveAddresses: stubResolve,
    });
    expect(result.status).toBe(200);
    expect(result.responseBytes).toBe(PLUGIN_NETWORK_MAX_RESPONSE_BYTES);
  });

  it('answers a hanging upstream with 504 upstream_timeout', async () => {
    await expect(
      fetchPluginNetwork({
        url: 'https://api.example.invalid/slow',
        method: 'GET',
        headers: {},
        timeoutMs: 1000,
        grantedOrigins: grants,
        dispatcher,
        resolveAddresses: stubResolve,
      }),
    ).rejects.toThrow(/timed out/i);
  }, 10_000);

  it('drops set-cookie from the upstream response and keeps the other headers', async () => {
    const result = await fetchPluginNetwork({
      url: 'https://api.example.invalid/cookies',
      method: 'GET',
      headers: {},
      timeoutMs: 5000,
      grantedOrigins: grants,
      dispatcher,
      resolveAddresses: stubResolve,
    });
    expect(result.headers['set-cookie']).toBeUndefined();
    expect(result.headers['x-ok']).toBe('yes');
  });

  it('passes an upstream 4xx status through as a 200-envelope status, not an error', async () => {
    const result = await fetchPluginNetwork({
      url: 'https://api.example.invalid/not-found',
      method: 'GET',
      headers: {},
      timeoutMs: 5000,
      grantedOrigins: grants,
      dispatcher,
      resolveAddresses: stubResolve,
    });
    expect(result.status).toBe(404);
    expect(result.body).toBe('{"missing":true}');
  });
});

// No-database wiring checks: these run always, without a
// database. They prove the route is registered, the auth hook
// runs before the kill-switch preHandler (401 without a
// session), and the route fails closed with 503
// service_unavailable when no database is configured.
describe('plugin network proxy without a database', () => {
  let noDbApp: FastifyInstance | undefined;

  beforeAll(async () => {
    noDbApp = await setup(null);
  });

  afterAll(async () => {
    if (noDbApp !== undefined) {
      await noDbApp.close();
      noDbApp = undefined;
    }
    app = undefined;
  });

  it('answers 401 without a session', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_NETWORK_FETCH_PATH,
      payload: { pluginId: 'net-plugin', workspaceId: WORKSPACE_OPAQUE_ID, url: 'https://api.example.invalid/' },
    });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });

  it('answers 503 service_unavailable with a session and no database', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_NETWORK_FETCH_PATH,
      headers: authHeaders('good-session'),
      payload: { pluginId: 'net-plugin', workspaceId: WORKSPACE_OPAQUE_ID, url: 'https://api.example.invalid/' },
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });

  it('answers 503 before parsing a bad body when there is no database', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_NETWORK_FETCH_PATH,
      headers: authHeaders('good-session'),
      payload: { url: 'http://api.example.invalid/' },
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });
});

function testConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    host: '127.0.0.1',
    port: 3001,
    databaseUrl: 'postgres://placeholder/placeholder',
    workspaceRoot: '/tmp',
    nodeEnv: 'development',
    logLevel: 'silent',
    checkTimeoutMs: 2000,
    overallTimeoutMs: 5000,
    warnings: [],
    registrationMode: 'closed',
    publicBaseUrl: undefined,
    trustProxy: false,
    cookieSecure: true,
    cfAccessEnabled: false,
    cfAccessTeamDomain: undefined,
    cfAccessAud: undefined,
    cfAccessServiceAud: undefined,
    cfAccessJwksCacheTtlSeconds: 3600,
    jwtAudience: undefined,
    authSecretConfigured: false,
    authSecretLengthOk: false,
    encryptionKeyConfigured: false,
    setupTokenConfigured: false,
    setupTokenLengthOk: false,
    maxBodyBytes: 1048576,
    ...overrides,
  };
}

describe('plugin network proxy through buildApp', () => {
  it('answers 401, not 404, without a session through the generated route index', async () => {
    const built = await buildApp({ config: testConfig(), pool: null, version: '0.39.2-fork.1' });
    try {
      const res = await built.inject({
        method: 'POST',
        url: PLUGIN_NETWORK_FETCH_PATH,
        payload: { pluginId: 'net-plugin', workspaceId: WORKSPACE_OPAQUE_ID, url: 'https://api.example.invalid/' },
      });
      expect(res.statusCode).toBe(401);
      expect(errorOf(res).code).toBe('unauthenticated');
    } finally {
      await built.close();
    }
  });
});

describe.skipIf(TEST_DATABASE_URL === '')(
  'plugin network proxy over live Postgres (E4, AD-1219)',
  () => {
    const NET_PLUGIN = 'net-plugin';
    const NO_NETWORK_PLUGIN = 'no-network-plugin';
    const DISABLED_PLUGIN = 'disabled-plugin';
    const SSRF_PLUGIN = 'ssrf-plugin';
    const MIXED_PLUGIN = 'mixed-plugin';
    const REDIR_PLUGIN = 'redir-plugin';
    const PROBE_PLUGIN = 'probe-plugin';
    const METER_PLUGIN = 'meter-plugin';
    const EGRESS_PLUGIN = 'egress-plugin';
    const CAP_PLUGIN = 'cap-plugin';
    const N4_PLUGIN = 'n4-plugin';
    const IP_PLUGIN = 'ip-plugin';
    const OTHER_ONLY_PLUGIN = 'other-only-plugin';
    const WS_PLUGINS = ['ws-a', 'ws-b', 'ws-c', 'ws-d', 'ws-e'];
    const CONC_PLUGINS = ['conc-a', 'conc-b', 'conc-c', 'conc-d'];
    const SSRF_ORIGINS = [
      'https://127.0.0.1',
      'https://10.0.0.5',
      'https://172.16.0.9',
      'https://192.168.1.1',
      'https://169.254.169.254',
      'https://[::1]',
      'https://[fc00::1]',
    ];

    function sliceFor(
      pluginId: string,
      overrides: { enablement?: string; origins?: string[] | null } = {},
    ): Record<string, unknown> {
      const permissions: Record<string, unknown> = {};
      if (overrides.origins !== null) {
        permissions['network.fetch'] = {
          granted: true,
          paths: overrides.origins ?? GRANTED_ORIGINS,
          manifestFingerprint: 'test-fingerprint',
        };
      }
      return {
        enablement: overrides.enablement ?? 'workspace',
        permissions,
        settings: {},
      };
    }

    async function seedPlugin(pluginId: string, ownerId: string): Promise<void> {
      await db.insert(pluginInstalls).values({
        userId: ownerId,
        pluginId,
        version: VERSION,
        contentHash: CONTENT_HASH,
        source: 'local',
        manifest: {
          manifestVersion: 1,
          id: pluginId,
          name: 'Network Plugin',
          version: VERSION,
          platforms: ['web'],
        },
        entrySource: null,
        locale: null,
        usage: null,
        previousVersion: null,
        pendingActivation: null,
      });
    }

    async function seedHostState(): Promise<void> {
      const state: Record<string, unknown> = {};
      state[NET_PLUGIN] = sliceFor(NET_PLUGIN);
      state[NO_NETWORK_PLUGIN] = sliceFor(NO_NETWORK_PLUGIN, { origins: null });
      state[DISABLED_PLUGIN] = sliceFor(DISABLED_PLUGIN, { enablement: 'disabled' });
      state[SSRF_PLUGIN] = sliceFor(SSRF_PLUGIN, { origins: SSRF_ORIGINS });
      state[MIXED_PLUGIN] = sliceFor(MIXED_PLUGIN, { origins: ['https://mixed.example.invalid'] });
      state[REDIR_PLUGIN] = sliceFor(REDIR_PLUGIN, {
        origins: [...GRANTED_ORIGINS, 'https://127.0.0.1', 'https://missing.example.invalid'],
      });
      state[PROBE_PLUGIN] = sliceFor(PROBE_PLUGIN, { origins: SSRF_ORIGINS });
      state[METER_PLUGIN] = sliceFor(METER_PLUGIN);
      state[EGRESS_PLUGIN] = sliceFor(EGRESS_PLUGIN);
      state[CAP_PLUGIN] = sliceFor(CAP_PLUGIN);
      state[N4_PLUGIN] = sliceFor(N4_PLUGIN);
      state[IP_PLUGIN] = sliceFor(IP_PLUGIN, { origins: ['https://93.184.216.34'] });
      for (const pluginId of WS_PLUGINS) {
        state[pluginId] = sliceFor(pluginId);
      }
      for (const pluginId of CONC_PLUGINS) {
        state[pluginId] = sliceFor(pluginId);
      }
      await db.insert(pluginHostState).values({
        userId,
        workspaceId: WORKSPACE_OPAQUE_ID,
        revision: 0,
        state,
      });
    }

    async function setControl(phase: string, killSwitchActive: boolean): Promise<void> {
      await db
        .update(pluginControl)
        .set({ phase, killSwitchActive })
        .where(eq(pluginControl.id, 1));
    }

    async function setEnablement(pluginId: string, enablement: string): Promise<void> {
      const [row] = await db
        .select()
        .from(pluginHostState)
        .where(
          and(
            eq(pluginHostState.userId, userId),
            eq(pluginHostState.workspaceId, WORKSPACE_OPAQUE_ID),
          ),
        )
        .limit(1);
      const state = { ...(row?.state as Record<string, unknown>) };
      const slice = { ...((state[pluginId] as Record<string, unknown>) ?? {}) };
      slice['enablement'] = enablement;
      state[pluginId] = slice;
      await db
        .update(pluginHostState)
        .set({ state })
        .where(
          and(
            eq(pluginHostState.userId, userId),
            eq(pluginHostState.workspaceId, WORKSPACE_OPAQUE_ID),
          ),
        );
    }

    async function auditRows(
      eventType: string,
      ownerId: string,
    ): Promise<Array<Record<string, unknown>>> {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.userId, ownerId), eq(auditEvents.eventType, eventType)))
        .orderBy(asc(auditEvents.id));
      return rows.map((row) => (row.metadata ?? {}) as Record<string, unknown>);
    }

    function postFetch(
      pluginId: string,
      body: Record<string, unknown>,
      session = 'good-session',
    ): Promise<LightMyRequestResponse> {
      const instance = app as FastifyInstance;
      return instance.inject({
        method: 'POST',
        url: PLUGIN_NETWORK_FETCH_PATH,
        headers: authHeaders(session),
        payload: body,
      });
    }

    function fetchBody(
      pluginId: string,
      url: string,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> {
      return { pluginId, workspaceId: WORKSPACE_OPAQUE_ID, url, ...extra };
    }

    beforeAll(async () => {
      const url = TEST_DATABASE_URL as string;
      await ensureDatabaseExists(url);
      await runMigrations({ databaseUrl: url });
      const handle = createDb(url, { max: 5 });
      db = handle.db;
      closeDb = handle.close;
      const stamp = Date.now();
      const [admin] = await db
        .insert(users)
        .values({ email: `network-admin-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
        .returning({ id: users.id });
      const [user] = await db
        .insert(users)
        .values({ email: `network-user-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
        .returning({ id: users.id });
      const [other] = await db
        .insert(users)
        .values({ email: `network-other-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
        .returning({ id: users.id });
      adminId = admin.id;
      userId = user.id;
      otherUserId = other.id;
      const [workspace] = await db
        .insert(workspaces)
        .values({ ownerUserId: userId, name: 'network-test', config: {} })
        .returning({ id: workspaces.id });
      workspaceId = workspace.id;
      await db.insert(workspaceMembers).values({
        workspaceId,
        userId,
        role: 'owner',
      });
      await db
        .insert(pluginControl)
        .values({ id: 1, phase: 'p3', killSwitchActive: false })
        .onConflictDoNothing();
      await setControl('p3', false);
      for (const pluginId of [
        NET_PLUGIN,
        NO_NETWORK_PLUGIN,
        DISABLED_PLUGIN,
        SSRF_PLUGIN,
        MIXED_PLUGIN,
        REDIR_PLUGIN,
        PROBE_PLUGIN,
        METER_PLUGIN,
        EGRESS_PLUGIN,
        CAP_PLUGIN,
        N4_PLUGIN,
        IP_PLUGIN,
        ...WS_PLUGINS,
        ...CONC_PLUGINS,
      ]) {
        await seedPlugin(pluginId, userId);
      }
      await seedPlugin(OTHER_ONLY_PLUGIN, otherUserId);
      await seedHostState();
      stubCalls.length = 0;
      await setup(db);
    }, 120_000);

    afterAll(async () => {
      if (app !== undefined) {
        await app.close();
        app = undefined;
      }
      if (closeDb !== undefined) {
        await closeDb();
      }
      // One-shot database: stop and delete the data afterwards.
      await dropDatabase(TEST_DATABASE_URL as string);
    }, 120_000);

    it('answers 401 without a session on the live app', async () => {
      const instance = app as FastifyInstance;
      const res = await instance.inject({
        method: 'POST',
        url: PLUGIN_NETWORK_FETCH_PATH,
        payload: fetchBody(NET_PLUGIN, 'https://api.example.invalid/'),
      });
      expect(res.statusCode).toBe(401);
      expect(errorOf(res).code).toBe('unauthenticated');
    });

    it('still answers the usage route with a router rejection, not a 200 (E4-24, transport usage stays without a handler)', async () => {
      const instance = app as FastifyInstance;
      const res = await instance.inject({
        method: 'GET',
        url: `/api/plugins/${NET_PLUGIN}/usage`,
        headers: noBodyHeaders('good-session'),
      });
      expect(res.statusCode).toBe(404);
      expect(errorOf(res).code).toBe('not_found');
    });

    it('round-trips a fetch to 200 and audits it with origin only, no full URL (E4-03, E4-23)', async () => {
      stubCalls.length = 0;
      const res = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/v1/notes'));
      expect(res.statusCode).toBe(200);
      const data = dataOf<{ url: string; status: number; headers: Record<string, string>; body: string }>(res);
      expect(data.url).toBe('https://api.example.invalid/v1/notes');
      expect(data.status).toBe(200);
      expect(data.body).toBe('{"ok":true}');
      expect(stubCalls).toHaveLength(1);
      expect(stubCalls[0]?.url).toBe('https://api.example.invalid/v1/notes');
      expect(stubCalls[0]?.addresses).toEqual(['93.184.216.34']);
      expect(stubCalls[0]?.hostname).toBe('api.example.invalid');
      const events = await auditRows('plugin_proxy_fetch', userId);
      const event = events.find((row) => row['pluginId'] === NET_PLUGIN);
      expect(event).toBeDefined();
      expect(event?.['origin']).toBe('https://api.example.invalid');
      expect(event?.['method']).toBe('GET');
      expect(event?.['status']).toBe(200);
      expect(typeof event?.['durationMs']).toBe('number');
      expect(event?.['responseBytes']).toBe('{"ok":true}'.length);
      expect(JSON.stringify(event)).not.toContain('/v1/notes');
    });

    it('answers 400 without pluginId and 404 for an uninstalled or another user plugin (E4-04)', async () => {
      const noId = await postFetch(NET_PLUGIN, {
        workspaceId: WORKSPACE_OPAQUE_ID,
        url: 'https://api.example.invalid/',
      });
      expect(noId.statusCode).toBe(400);
      expect(errorOf(noId).code).toBe('validation_failed');
      const missing = await postFetch('not-installed-plugin', fetchBody('not-installed-plugin', 'https://api.example.invalid/'));
      expect(missing.statusCode).toBe(404);
      expect(errorOf(missing).code).toBe('not_found');
      const otherOnly = await postFetch(OTHER_ONLY_PLUGIN, fetchBody(OTHER_ONLY_PLUGIN, 'https://api.example.invalid/'));
      expect(otherOnly.statusCode).toBe(404);
      expect(errorOf(otherOnly).code).toBe('not_found');
    });

    it('answers 403 origin_not_granted outside the grant and never fetches (E4-05)', async () => {
      stubCalls.length = 0;
      const res = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://other.example.invalid/x'));
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).code).toBe('forbidden');
      expect(errorOf(res).details['reason']).toBe('origin_not_granted');
      expect(stubCalls).toHaveLength(0);
    });

    it('answers 403 for a plugin without network.fetch and never fetches (E4-05)', async () => {
      stubCalls.length = 0;
      const res = await postFetch(NO_NETWORK_PLUGIN, fetchBody(NO_NETWORK_PLUGIN, 'https://api.example.invalid/'));
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).code).toBe('forbidden');
      expect(stubCalls).toHaveLength(0);
    });

    it('answers 403 while disabled and 200 after re-enable, with no fetch while disabled (E4-06)', async () => {
      stubCalls.length = 0;
      const denied = await postFetch(DISABLED_PLUGIN, fetchBody(DISABLED_PLUGIN, 'https://api.example.invalid/'));
      expect(denied.statusCode).toBe(403);
      expect(errorOf(denied).code).toBe('forbidden');
      expect(stubCalls).toHaveLength(0);
      await setEnablement(DISABLED_PLUGIN, 'workspace');
      const allowed = await postFetch(DISABLED_PLUGIN, fetchBody(DISABLED_PLUGIN, 'https://api.example.invalid/'));
      expect(allowed.statusCode).toBe(200);
      expect(stubCalls).toHaveLength(1);
    });

    it('answers 403 plugin_phase_off on p2 and 200 on p3, then restores p3 (E4-07)', async () => {
      await setControl('p2', false);
      const denied = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/'));
      expect(denied.statusCode).toBe(403);
      expect(errorOf(denied).code).toBe('plugin_phase_off');
      await setControl('p3', false);
      const allowed = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/'));
      expect(allowed.statusCode).toBe(200);
    });

    it('answers 503 while the kill switch is on and 200 again after it flips off (E4-08)', async () => {
      await setControl('p3', true);
      const denied = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/'));
      expect(denied.statusCode).toBe(503);
      expect(errorOf(denied).code).toBe('plugin_disabled');
      await setControl('p3', false);
      const allowed = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/'));
      expect(allowed.statusCode).toBe(200);
    });

    it('refuses loopback, private, link-local, and metadata targets with 403 ssrf_rejected and never fetches (E4-09)', async () => {
      stubCalls.length = 0;
      const targets = [
        'https://127.0.0.1/x',
        'https://10.0.0.5/x',
        'https://172.16.0.9/x',
        'https://192.168.1.1/x',
        'https://169.254.169.254/latest/meta-data/',
        'https://[::1]/x',
        'https://[fc00::1]/x',
      ];
      for (const url of targets) {
        const res = await postFetch(SSRF_PLUGIN, fetchBody(SSRF_PLUGIN, url));
        expect(res.statusCode).toBe(403);
        expect(errorOf(res).code).toBe('ssrf_rejected');
      }
      expect(stubCalls).toHaveLength(0);
      const events = await auditRows('plugin_proxy_ssrf_rejected', userId);
      const ssrfEvents = events.filter((row) => row['pluginId'] === SSRF_PLUGIN);
      expect(ssrfEvents.length).toBeGreaterThanOrEqual(targets.length);
      for (const event of ssrfEvents) {
        expect(event['reason']).toBe('non_global_address');
        expect(JSON.stringify(event)).not.toContain('169.254.169.254/latest');
      }
    });

    it('refuses a hostname that resolves to a mixed address set whole (E4-10)', async () => {
      stubCalls.length = 0;
      const res = await postFetch(MIXED_PLUGIN, fetchBody(MIXED_PLUGIN, 'https://mixed.example.invalid/x'));
      expect(res.statusCode).toBe(403);
      expect(errorOf(res).code).toBe('ssrf_rejected');
      expect(stubCalls).toHaveLength(0);
      const events = await auditRows('plugin_proxy_ssrf_rejected', userId);
      const event = events.find((row) => row['pluginId'] === MIXED_PLUGIN);
      expect(event?.['reason']).toBe('mixed_addresses');
    });

    it('follows a valid redirect, refuses a private or ungranted redirect, and caps the chain at 5 (E4-11)', async () => {
      const ok = await postFetch(REDIR_PLUGIN, fetchBody(REDIR_PLUGIN, 'https://api.example.invalid/start'));
      expect(ok.statusCode).toBe(200);
      const okData = dataOf<{ url: string; status: number; body: string }>(ok);
      expect(okData.url).toBe('https://cdn.example.invalid/final');
      expect(okData.body).toBe('{"final":true}');
      const toPrivate = await postFetch(REDIR_PLUGIN, fetchBody(REDIR_PLUGIN, 'https://api.example.invalid/to-private'));
      expect(toPrivate.statusCode).toBe(403);
      expect(errorOf(toPrivate).code).toBe('ssrf_rejected');
      const toOther = await postFetch(REDIR_PLUGIN, fetchBody(REDIR_PLUGIN, 'https://api.example.invalid/to-other'));
      expect(toOther.statusCode).toBe(403);
      expect(errorOf(toOther).code).toBe('forbidden');
      expect(errorOf(toOther).details['reason']).toBe('origin_not_granted');
      const loop = await postFetch(REDIR_PLUGIN, fetchBody(REDIR_PLUGIN, 'https://api.example.invalid/loop-0'));
      expect(loop.statusCode).toBe(502);
      expect(errorOf(loop).code).toBe('upstream_too_many_redirects');
    });

    it('audits a refused redirect hop with the refused hop origin, and audits a failed redirect hop as a fetch (review N2)', async () => {
      const ssrfBefore = (await auditRows('plugin_proxy_ssrf_rejected', userId)).filter(
        (row) => row['pluginId'] === REDIR_PLUGIN && row['origin'] === 'https://127.0.0.1',
      ).length;
      const fetchBefore = (await auditRows('plugin_proxy_fetch', userId)).filter(
        (row) => row['pluginId'] === REDIR_PLUGIN && row['status'] === 302,
      ).length;
      const toPrivate = await postFetch(REDIR_PLUGIN, fetchBody(REDIR_PLUGIN, 'https://api.example.invalid/to-private'));
      expect(toPrivate.statusCode).toBe(403);
      expect(errorOf(toPrivate).code).toBe('ssrf_rejected');
      const ssrfAfter = (await auditRows('plugin_proxy_ssrf_rejected', userId)).filter(
        (row) => row['pluginId'] === REDIR_PLUGIN && row['origin'] === 'https://127.0.0.1',
      ).length;
      // One new SSRF row with the refused hop origin, not the
      // first hop origin (https://api.example.invalid).
      expect(ssrfAfter).toBe(ssrfBefore + 1);
      const toMissing = await postFetch(REDIR_PLUGIN, fetchBody(REDIR_PLUGIN, 'https://api.example.invalid/to-missing'));
      expect(toMissing.statusCode).toBe(502);
      expect(errorOf(toMissing).code).toBe('upstream_error');
      expect(errorOf(toMissing).details['reason']).toBe('dns_failed');
      const fetchAfter = (await auditRows('plugin_proxy_fetch', userId)).filter(
        (row) => row['pluginId'] === REDIR_PLUGIN && row['status'] === 302,
      ).length;
      // The first hop reached the upstream and answered 302
      // before the redirect hop failed DNS, so the fetch is
      // audited even though the answer is an error.
      expect(fetchAfter).toBe(fetchBefore + 1);
    });

    it('rejects bad URL shapes with 400 (E4-12)', async () => {
      for (const url of [
        'http://api.example.invalid/x',
        'https://user:pass@api.example.invalid/x',
        'https://api.example.invalid/x#frag',
        '/relative/path',
        `https://api.example.invalid/${'a'.repeat(2048)}`,
      ]) {
        const res = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, url));
        expect(res.statusCode).toBe(400);
        expect(errorOf(res).code).toBe('validation_failed');
      }
    });

    it('rejects forbidden headers with 400 and strips set-cookie from responses (E4-20)', async () => {
      for (const headers of [
        { authorization: 'Bearer x' },
        { cookie: 'a=b' },
        { 'proxy-authorization': 'Basic x' },
      ]) {
        const res = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/', { headers }));
        expect(res.statusCode).toBe(400);
        expect(errorOf(res).code).toBe('validation_failed');
      }
      // x-csrf-token is NOT in the server forbidden list
      // (desain E4 seksi 2.5 butir 1): the client bans it in
      // fetchNetwork (seksi 3.6) because the handler adds the
      // token itself. The server does not reject it.
      const many: Record<string, string> = {};
      for (let i = 0; i < 101; i += 1) {
        many[`x-h-${i}`] = 'v';
      }
      const tooMany = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/', { headers: many }));
      expect(tooMany.statusCode).toBe(400);
      const tooBig = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/', {
        headers: { 'x-big': 'a'.repeat(8193) },
      }));
      expect(tooBig.statusCode).toBe(400);
      const cookies = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/cookies'));
      expect(cookies.statusCode).toBe(200);
      const data = dataOf<{ headers: Record<string, string> }>(cookies);
      expect(data.headers['set-cookie']).toBeUndefined();
      expect(data.headers['x-ok']).toBe('yes');
    });

    it('rejects an oversized body with 413, a GET body and OPTIONS with 400, and bad timeouts with 400 (E4-21, E4-19)', async () => {
      const big = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/', {
        method: 'POST',
        body: 'a'.repeat(2 * 1024 * 1024 + 1),
      }));
      expect(big.statusCode).toBe(413);
      expect(errorOf(big).code).toBe('payload_too_large');
      const getBody = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/', { body: 'x' }));
      expect(getBody.statusCode).toBe(400);
      // A GET with an empty-string body is also refused: the
      // body field being present is the violation (review N4).
      const getEmptyBody = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/', { body: '' }));
      expect(getEmptyBody.statusCode).toBe(400);
      expect(errorOf(getEmptyBody).code).toBe('validation_failed');
      const options = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/', { method: 'OPTIONS' }));
      expect(options.statusCode).toBe(400);
      for (const timeoutMs of [999, 30001]) {
        const res = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/', { timeoutMs }));
        expect(res.statusCode).toBe(400);
        expect(errorOf(res).code).toBe('validation_failed');
      }
      const maxTimeout = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/', { timeoutMs: 30000 }));
      expect(maxTimeout.statusCode).toBe(200);
    });

    it('answers a hanging upstream with 504 upstream_timeout (E4-19)', async () => {
      const res = await postFetch(NET_PLUGIN, fetchBody(NET_PLUGIN, 'https://api.example.invalid/slow', { timeoutMs: 1000 }));
      expect(res.statusCode).toBe(504);
      expect(errorOf(res).code).toBe('upstream_timeout');
    }, 10_000);

    it('answers a response over 2 MiB with 502 upstream_too_large and accepts exactly 2 MiB (E4-18)', async () => {
      const big = await postFetch(CAP_PLUGIN, fetchBody(CAP_PLUGIN, 'https://api.example.invalid/big'));
      expect(big.statusCode).toBe(502);
      expect(errorOf(big).code).toBe('upstream_too_large');
      const exact = await postFetch(CAP_PLUGIN, fetchBody(CAP_PLUGIN, 'https://api.example.invalid/exact'));
      expect(exact.statusCode).toBe(200);
      const data = dataOf<{ body: string }>(exact);
      expect(data.body.length).toBe(2 * 1024 * 1024);
    });

    it('caps fetches at 60 per minute per plugin with 429 and Retry-After 60 (E4-14)', async () => {
      for (let i = 0; i < 60; i += 1) {
        const res = await postFetch(METER_PLUGIN, fetchBody(METER_PLUGIN, 'https://api.example.invalid/'));
        expect(res.statusCode).toBe(200);
      }
      const denied = await postFetch(METER_PLUGIN, fetchBody(METER_PLUGIN, 'https://api.example.invalid/'));
      expect(denied.statusCode).toBe(429);
      expect(errorOf(denied).code).toBe('rate_limited');
      expect(denied.headers['retry-after']).toBe('60');
      advanceClock(61_000);
    });

    it('caps SSRF probing at 10 per minute per plugin with 429 and Retry-After 60 (E4-13)', async () => {
      for (let i = 0; i < 10; i += 1) {
        const res = await postFetch(PROBE_PLUGIN, fetchBody(PROBE_PLUGIN, 'https://127.0.0.1/x'));
        expect(res.statusCode).toBe(403);
        expect(errorOf(res).code).toBe('ssrf_rejected');
      }
      const denied = await postFetch(PROBE_PLUGIN, fetchBody(PROBE_PLUGIN, 'https://127.0.0.1/x'));
      expect(denied.statusCode).toBe(429);
      expect(errorOf(denied).code).toBe('rate_limited');
      expect(denied.headers['retry-after']).toBe('60');
      advanceClock(61_000);
    });

    it('caps egress at 20 MiB per minute per plugin with 429 and a discarded body (E4-16)', async () => {
      stubCalls.length = 0;
      for (let i = 0; i < 10; i += 1) {
        const res = await postFetch(EGRESS_PLUGIN, fetchBody(EGRESS_PLUGIN, 'https://api.example.invalid/exact'));
        expect(res.statusCode).toBe(200);
      }
      const denied = await postFetch(EGRESS_PLUGIN, fetchBody(EGRESS_PLUGIN, 'https://api.example.invalid/exact'));
      expect(denied.statusCode).toBe(429);
      expect(errorOf(denied).code).toBe('rate_limited');
      expect(stubCalls).toHaveLength(11);
      advanceClock(61_000);
    }, 60_000);

    it('caps fetches at 240 per minute per workspace across plugins (E4-15)', async () => {
      for (const pluginId of ['ws-a', 'ws-b', 'ws-c', 'ws-d']) {
        for (let i = 0; i < 60; i += 1) {
          const res = await postFetch(pluginId, fetchBody(pluginId, 'https://api.example.invalid/'));
          expect(res.statusCode).toBe(200);
        }
      }
      const denied = await postFetch('ws-e', fetchBody('ws-e', 'https://api.example.invalid/'));
      expect(denied.statusCode).toBe(429);
      expect(errorOf(denied).code).toBe('rate_limited');
      expect(denied.headers['retry-after']).toBe('60');
      advanceClock(61_000);
    }, 60_000);

    it('keeps the meter and proxy budgets separate (E4-17, putusan N4)', async () => {
      const instance = app as FastifyInstance;
      // Scenario A: 60 storage calls spend the meter budget;
      // the first proxy fetch still answers 200.
      for (let i = 0; i < 60; i += 1) {
        const res = await instance.inject({
          method: 'PUT',
          url: `/api/plugins/${N4_PLUGIN}/storage/${encodeURIComponent(`device:${N4_PLUGIN}:k${i}`)}`,
          headers: authHeaders('good-session'),
          payload: { value: 'x' },
        });
        expect(res.statusCode).toBe(200);
      }
      const fetchAfterMeter = await postFetch(N4_PLUGIN, fetchBody(N4_PLUGIN, 'https://api.example.invalid/'));
      expect(fetchAfterMeter.statusCode).toBe(200);
      advanceClock(61_000);
      // Scenario B: 60 proxy fetches spend the proxy budget;
      // a storage PUT still answers 200.
      for (let i = 0; i < 60; i += 1) {
        const res = await postFetch(N4_PLUGIN, fetchBody(N4_PLUGIN, 'https://api.example.invalid/'));
        expect(res.statusCode).toBe(200);
      }
      const putAfterProxy = await instance.inject({
        method: 'PUT',
        url: `/api/plugins/${N4_PLUGIN}/storage/${encodeURIComponent(`device:${N4_PLUGIN}:after`)}`,
        headers: authHeaders('good-session'),
        payload: { value: 'x' },
      });
      expect(putAfterProxy.statusCode).toBe(200);
      advanceClock(61_000);
    }, 60_000);

    it('caps concurrency at 4 per plugin and 16 global, then frees the slots (E4-22)', async () => {
      armBlockGate();
      const pending: Array<Promise<LightMyRequestResponse>> = [];
      for (const pluginId of CONC_PLUGINS) {
        for (let i = 0; i < 4; i += 1) {
          pending.push(postFetch(pluginId, fetchBody(pluginId, 'https://api.example.invalid/block')));
        }
      }
      const deadline = Date.now() + 10_000;
      while (stubCalls.filter((call) => call.url.endsWith('/block')).length < 16 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(stubCalls.filter((call) => call.url.endsWith('/block')).length).toBe(16);
      const seventeenth = await postFetch('conc-a', fetchBody('conc-a', 'https://api.example.invalid/block'));
      expect(seventeenth.statusCode).toBe(429);
      expect(errorOf(seventeenth).code).toBe('rate_limited');
      releaseBlockGate();
      const results = await Promise.all(pending);
      for (const res of results) {
        expect(res.statusCode).toBe(200);
      }
      const after = await postFetch('conc-a', fetchBody('conc-a', 'https://api.example.invalid/'));
      expect(after.statusCode).toBe(200);
      advanceClock(61_000);
    }, 30_000);

    it('fetches a literal-IP origin through the pin with only the validated address (E4-10)', async () => {
      stubCalls.length = 0;
      const res = await postFetch(IP_PLUGIN, fetchBody(IP_PLUGIN, 'https://93.184.216.34/'));
      expect(res.statusCode).toBe(200);
      expect(stubCalls).toHaveLength(1);
      expect(stubCalls[0]?.addresses).toEqual(['93.184.216.34']);
      expect(stubCalls[0]?.hostname).toBe('93.184.216.34');
    });
  },
);
