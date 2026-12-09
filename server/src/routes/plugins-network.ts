// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin network proxy route of E4 (AD-1219, desain E4 seksi 2,
// rank 167). One route, group plugins-network:
//
//   POST /api/plugins/network/fetch
//
// The proxy is the only network path for web plugins: a plugin
// never fetches directly (the client allowlist is empty). The
// server fetches on the plugin's behalf after every check
// below passes.
//
// Order of checks (desain E4 seksi 2.7, binding):
// 0. Global auth hook (session + Origin + CSRF) runs first.
// 1. Kill-switch preHandler (shared guard): 503 plugin_disabled
//    while the switch is active, before the handler runs.
// 2. Parse body and fields (pluginId, workspaceId, url, method,
//    headers, body, timeoutMs): 400 validation_failed on a bad
//    shape. Parsing touches no network and reads no plugin row.
//    The URL shape itself (https only, no credentials, no
//    fragment, at most 2048 characters) is validated here by the
//    SSRF guard's parser.
// 3. Second-layer kill-switch check in the handler: 503
//    plugin_disabled, same as the E1/E3 routes.
// 4. Phase gate: 403 plugin_phase_off while the phase is below
//    p3 (off, p1, or p2). The gate is checked before the plugin
//    row is read, so the installed state does not leak while the
//    gate is closed.
// 5. Plugin row for this user: 404 not_found when not installed.
// 6. Server permission check (the last enforcer, REQUIRED on
//    this route; the departure from the E3 precedent is recorded
//    in desain E4 seksi 2.7 butir 6): load the plugin_host_state
//    row for (user, workspaceId body) and require (a) the slice
//    enablement is workspace or all-workspaces, (b) the
//    network.fetch permission is granted true, (c) the request
//    origin is exactly one grant origin in the slice. Any
//    failure answers 403 forbidden; an origin outside the grant
//    carries details.reason origin_not_granted.
// 7. SSRF guard (desain E4 seksi 2.4): resolve the hostname to
//    all addresses and refuse whole when any is non-global.
//    A refusal counts toward the probing bucket (10/min per
//    plugin) and is audited as plugin_proxy_ssrf_rejected. A
//    grant-origin refusal in step 6 does NOT count toward
//    probing (it is a permission refusal, not probing).
// 8. Proxy meter: checkAndCountPluginProxyFetch (60/min per
//    plugin, 240/min per workspace, fixed 60-second window),
//    then the in-flight concurrency cap (4 per plugin, 16
//    global, per process). Either refusal answers 429
//    rate_limited with Retry-After 60.
// 9. Upstream fetch (services/plugins/plugin-network-fetch.ts)
//    with the shared timeout budget, the 2 MiB cap, and at most
//    5 redirects, each hop re-validated in full.
// 10. Egress: checkAndCountPluginProxyEgress with the received
//     byte count; a refusal answers 429 rate_limited with the
//     body discarded.
// 11. Audit plugin_proxy_fetch for every fetch that reached the
//     upstream (metadata pluginId, origin, method, status,
//     durationMs, responseBytes; never the full URL, query,
//     headers, or body). Fetches refused before the upstream
//     write no plugin_proxy_fetch; SSRF refusals write only
//     plugin_proxy_ssrf_rejected.
//
// Meter scopes are the plugin_proxy:* scopes (desain E4 seksi
// 2.10.2, putusan N4): the proxy route uses the proxy helpers
// and the E3 routes keep using the meter helpers. The buckets
// are never merged.
//
// Kill switch (desain E4 seksi 5.2 K9/K10): the preHandler and
// the second check both apply with no Jalan A exception. A
// fetch already running when the switch flips is left to
// finish within its timeout / 2 MiB cap (at most 30 seconds);
// no new call passes after the flip.
//
// No E4 route executes anything (AD-14): the upstream body is
// data, returned as a string, never evaluated as code.

import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import { AUDIT_EVENT_TYPES } from '../auth/values.js';
import type { Database } from '../db/index.js';
import { auditEvents, pluginControl, pluginHostState, pluginInstalls } from '../db/schema/index.js';
import { getPrincipal, type SessionPrincipal } from '../middleware/auth-hook.js';
import {
  checkAndCountPluginProxyEgress,
  checkAndCountPluginProxyFetch,
  checkAndCountPluginProxyProbing,
} from '../middleware/rate-limit.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import {
  fetchPluginNetwork,
  pinnedHttpsDispatcher,
  PluginNetworkRedirectHopError,
  PluginNetworkUpstreamError,
  type UpstreamDispatcher,
} from '../services/plugins/plugin-network-fetch.js';
import {
  parseNetworkTarget,
  resolveValidatedAddresses,
  validateGrantedOrigin,
  type DnsLookupFn,
  type NetworkTarget,
} from '../services/plugins/plugin-network-guard.js';
import { isPhaseAtLeastP3 } from './plugins-storage.js';
import { createPluginKillSwitchPreHandler } from './plugins-kill-switch-guard.js';
import type { WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';

export const PLUGIN_NETWORK_FETCH_PATH = '/api/plugins/network/fetch';

// Wire limits (desain E4 seksi 2.3 and 2.5).
export const PLUGIN_NETWORK_FETCH_BODY_LIMIT_BYTES = 4 * 1024 * 1024;
export const PLUGIN_NETWORK_MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;
export const PLUGIN_NETWORK_MAX_HEADER_COUNT = 100;
export const PLUGIN_NETWORK_MAX_HEADER_VALUE_BYTES = 8 * 1024;
export const PLUGIN_NETWORK_MAX_URL_CHARS = 2048;
export const PLUGIN_NETWORK_MAX_PLUGIN_ID_CHARS = 256;
export const PLUGIN_NETWORK_DEFAULT_TIMEOUT_MS = 15000;
export const PLUGIN_NETWORK_MIN_TIMEOUT_MS = 1000;
export const PLUGIN_NETWORK_MAX_TIMEOUT_MS = 30000;
export const PLUGIN_NETWORK_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const PLUGIN_NETWORK_HEADER_NAME_PATTERN = /^[a-z0-9-]{1,100}$/;

// Server-side concurrency caps (desain E4 seksi 2.5 butir 5):
// the broker numbers, enforced per process as a second layer
// under the per-minute proxy meter.
export const PLUGIN_NETWORK_MAX_CONCURRENT_PER_PLUGIN = 4;
export const PLUGIN_NETWORK_MAX_CONCURRENT_GLOBAL = 16;

// Forbidden request headers (desain E4 seksi 2.5 butir 1):
// the broker list plus authorization and proxy-authorization.
// A forbidden header is refused with 400, never dropped
// silently. Server credentials are never added to the upstream
// request (desain E4 seksi 2.5 butir 2).
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'connection',
  'content-length',
  'cookie',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'authorization',
  'proxy-authorization',
]);

export interface PluginNetworkRouteDeps {
  // Drizzle handle, or null when no DATABASE_URL is configured.
  // Null fails closed with 503 per request (the kill-switch
  // preHandler already answers 503 before the handler runs).
  db: Database | null;
  // Session-to-workspace identity resolver for the meter
  // workspace key. Absent when no DATABASE_URL is configured;
  // the key then falls back to the user id.
  resolveIdentity?: WorkspaceIdentityResolver;
  // Auth context for the proxy rate-limit store and secret.
  // The proxy meter fails closed when the store is missing:
  // an unmetered egress is never allowed.
  auth?: AuthContext;
  // Upstream dispatcher. Production registration uses the
  // pinned HTTPS dispatcher; specs inject a stub.
  fetchUpstream?: UpstreamDispatcher;
  // DNS resolver for the SSRF guard. Production uses the
  // system resolver; specs inject a stub.
  resolveAddresses?: DnsLookupFn;
}

// In-flight counters (per process, desain E4 seksi 2.5 butir
// 5). Keyed by plugin id for the per-plugin cap, plus one
// global counter.
const inFlightByPlugin = new Map<string, number>();
let inFlightGlobal = 0;

function tryAcquireConcurrency(pluginId: string): boolean {
  const perPlugin = inFlightByPlugin.get(pluginId) ?? 0;
  if (perPlugin >= PLUGIN_NETWORK_MAX_CONCURRENT_PER_PLUGIN) {
    return false;
  }
  if (inFlightGlobal >= PLUGIN_NETWORK_MAX_CONCURRENT_GLOBAL) {
    return false;
  }
  inFlightByPlugin.set(pluginId, perPlugin + 1);
  inFlightGlobal += 1;
  return true;
}

function releaseConcurrency(pluginId: string): void {
  const perPlugin = inFlightByPlugin.get(pluginId) ?? 0;
  if (perPlugin <= 1) {
    inFlightByPlugin.delete(pluginId);
  } else {
    inFlightByPlugin.set(pluginId, perPlugin - 1);
  }
  inFlightGlobal = Math.max(0, inFlightGlobal - 1);
}

interface ParsedNetworkFetchBody {
  pluginId: string;
  workspaceId: string;
  target: NetworkTarget;
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

function parseNetworkFetchBody(body: unknown): ParsedNetworkFetchBody {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw ApiError.validation('The request body must be an object.', { field: 'body' });
  }
  const record = body as Record<string, unknown>;
  const pluginId = record['pluginId'];
  if (
    typeof pluginId !== 'string' ||
    pluginId === '' ||
    pluginId.length > PLUGIN_NETWORK_MAX_PLUGIN_ID_CHARS
  ) {
    throw ApiError.validation('The pluginId field is required.', { field: 'pluginId' });
  }
  const workspaceId = record['workspaceId'];
  if (typeof workspaceId !== 'string' || workspaceId === '') {
    throw ApiError.validation('The workspaceId field is required.', { field: 'workspaceId' });
  }
  // URL shape (scheme, credentials, fragment, length) is
  // validated here, before any plugin row is read.
  const target = parseNetworkTarget(record['url']);
  const methodRaw = record['method'] ?? 'GET';
  if (
    typeof methodRaw !== 'string' ||
    !(PLUGIN_NETWORK_METHODS as readonly string[]).includes(methodRaw)
  ) {
    throw ApiError.validation('The method is not allowed.', { field: 'method' });
  }
  const method = methodRaw;
  const headersRaw = record['headers'] ?? {};
  if (typeof headersRaw !== 'object' || headersRaw === null || Array.isArray(headersRaw)) {
    throw ApiError.validation('The headers field must be an object.', { field: 'headers' });
  }
  const entries = Object.entries(headersRaw as Record<string, unknown>);
  if (entries.length > PLUGIN_NETWORK_MAX_HEADER_COUNT) {
    throw ApiError.validation('Too many headers.', { field: 'headers' });
  }
  const headers: Record<string, string> = {};
  for (const [rawName, value] of entries) {
    const name = rawName.toLowerCase();
    if (!PLUGIN_NETWORK_HEADER_NAME_PATTERN.test(name)) {
      throw ApiError.validation('The header name is not valid.', { field: `headers.${rawName}` });
    }
    if (FORBIDDEN_REQUEST_HEADERS.has(name) || name.startsWith('proxy-')) {
      throw ApiError.validation('The header is not allowed.', { field: `headers.${name}` });
    }
    if (typeof value !== 'string') {
      throw ApiError.validation('The header value must be a string.', { field: `headers.${name}` });
    }
    if (Buffer.byteLength(value, 'utf8') > PLUGIN_NETWORK_MAX_HEADER_VALUE_BYTES) {
      throw ApiError.validation('The header value is too large.', { field: `headers.${name}` });
    }
    headers[name] = value;
  }
  let requestBody: string | undefined;
  if (record['body'] !== undefined) {
    if (typeof record['body'] !== 'string') {
      throw ApiError.validation('The body field must be a string.', { field: 'body' });
    }
    requestBody = record['body'];
    if (Buffer.byteLength(requestBody, 'utf8') > PLUGIN_NETWORK_MAX_REQUEST_BODY_BYTES) {
      throw ApiError.payloadTooLarge('The request body is too large.');
    }
    if (method === 'GET') {
      // A GET request must not carry a body at all (desain E4
      // seksi 2.6): the field being present is the violation,
      // even when its value is the empty string (review N4).
      // An empty body writes nothing upstream, but accepting
      // it here would let the wire shape drift from the
      // design table.
      throw ApiError.validation('A GET request must not carry a body.', { field: 'body' });
    }
  }
  const timeoutRaw = record['timeoutMs'] ?? PLUGIN_NETWORK_DEFAULT_TIMEOUT_MS;
  if (
    typeof timeoutRaw !== 'number' ||
    !Number.isInteger(timeoutRaw) ||
    timeoutRaw < PLUGIN_NETWORK_MIN_TIMEOUT_MS ||
    timeoutRaw > PLUGIN_NETWORK_MAX_TIMEOUT_MS
  ) {
    throw ApiError.validation('The timeoutMs field is out of range.', { field: 'timeoutMs' });
  }
  return { pluginId, workspaceId, target, method, headers, body: requestBody, timeoutMs: timeoutRaw };
}

function requireDb(db: Database | null): Database {
  if (db === null) {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  return db;
}

function userAgentOf(request: FastifyRequest): string | null {
  const value = request.headers['user-agent'];
  return typeof value === 'string' ? value : null;
}

interface ControlRow {
  phase: string;
  killSwitchActive: boolean;
}

async function readControl(db: Database): Promise<ControlRow | undefined> {
  try {
    const [control] = await db
      .select()
      .from(pluginControl)
      .where(eq(pluginControl.id, 1))
      .limit(1);
    return control;
  } catch {
    throw ApiError.serviceUnavailable('The plugin store is not available.');
  }
}

function pluginDisabledError(): ApiError {
  return new ApiError(503, 'plugin_disabled', 'Plugins are disabled by the kill switch.', {
    retryable: true,
  });
}

function pluginPhaseOffError(): ApiError {
  return new ApiError(
    403,
    'plugin_phase_off',
    'Plugin network fetch is not available while the plugin phase is below p3.',
  );
}

// Second-layer enforcement (the preHandler is the first
// layer): refuse before touching any plugin row. A missing
// control row reads as phase 'off' with the switch inactive,
// the migration default (desain E1 seksi 6).
function enforceControl(control: ControlRow | undefined): void {
  if (control?.killSwitchActive === true) {
    throw pluginDisabledError();
  }
  if (!isPhaseAtLeastP3(control?.phase ?? 'off')) {
    throw pluginPhaseOffError();
  }
}

async function requireInstalled(db: Database, userId: string, pluginId: string): Promise<void> {
  let row;
  try {
    [row] = await db
      .select({ id: pluginInstalls.id })
      .from(pluginInstalls)
      .where(and(eq(pluginInstalls.userId, userId), eq(pluginInstalls.pluginId, pluginId)))
      .limit(1);
  } catch {
    throw ApiError.serviceUnavailable('The plugin store is not available.');
  }
  if (row === undefined) {
    throw ApiError.notFound('The plugin is not installed.');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Server permission check (desain E4 seksi 2.7 butir 6): the
// host-state slice for (user, workspaceId body) must enable
// the plugin for this workspace, the network.fetch permission
// must be granted, and the request origin must be exactly one
// grant origin. Returns the granted origins for the redirect
// re-validation. Any failure answers 403 forbidden.
async function readGrantedOrigins(
  db: Database,
  userId: string,
  workspaceId: string,
  pluginId: string,
  origin: string,
): Promise<string[]> {
  const forbidden = (details?: Record<string, unknown>): ApiError =>
    new ApiError(403, 'forbidden', 'The plugin does not have permission for network fetch.', {
      details,
    });
  let hostRow;
  try {
    [hostRow] = await db
      .select()
      .from(pluginHostState)
      .where(
        and(
          eq(pluginHostState.userId, userId),
          eq(pluginHostState.workspaceId, workspaceId),
        ),
      )
      .limit(1);
  } catch {
    throw ApiError.serviceUnavailable('The plugin store is not available.');
  }
  if (hostRow === undefined || !isRecord(hostRow.state)) {
    throw forbidden();
  }
  const slice = hostRow.state[pluginId];
  if (!isRecord(slice)) {
    throw forbidden();
  }
  const enablement = slice['enablement'];
  if (enablement !== 'workspace' && enablement !== 'all-workspaces') {
    throw forbidden();
  }
  const permissions = slice['permissions'];
  if (!isRecord(permissions)) {
    throw forbidden();
  }
  const grant = permissions['network.fetch'];
  if (!isRecord(grant) || grant['granted'] !== true) {
    throw forbidden();
  }
  const paths = grant['paths'];
  const grantedOrigins =
    paths === undefined
      ? []
      : Array.isArray(paths)
        ? paths.filter((entry): entry is string => typeof entry === 'string')
        : null;
  if (grantedOrigins === null) {
    throw forbidden();
  }
  try {
    validateGrantedOrigin(origin, grantedOrigins);
  } catch (error) {
    if (error instanceof ApiError && error.code === 'forbidden') {
      throw forbidden({ reason: 'origin_not_granted' });
    }
    throw error;
  }
  return grantedOrigins;
}

// Meter workspace key (the plugin-meter.ts discipline): the
// session workspace UUID when it resolves, else the user id.
// The opaque client workspaceId is never a meter key (F4).
async function resolveMeterWorkspaceKey(
  resolveIdentity: WorkspaceIdentityResolver | undefined,
  principal: SessionPrincipal,
): Promise<string> {
  if (resolveIdentity !== undefined) {
    try {
      const identity = await resolveIdentity(principal);
      if (identity !== null && identity.workspaceId !== '') {
        return `ws:${identity.workspaceId}`;
      }
    } catch {
      // Identity failure is the handler's problem, not the
      // meter's: fall through to the user fallback below.
    }
  }
  return `user:${principal.userId}`;
}

function requireProxyStore(deps: PluginNetworkRouteDeps): {
  store: NonNullable<AuthContext['store']>;
  authSecret: string | undefined;
} {
  const store = deps.auth?.store ?? null;
  if (store === null) {
    throw ApiError.serviceUnavailable('The plugin proxy meter is not available.');
  }
  return { store, authSecret: deps.auth?.authSecret };
}

async function recordProxyFetch(
  db: Database,
  request: FastifyRequest,
  userId: string,
  pluginId: string,
  origin: string,
  method: string,
  status: number,
  startedAtMs: number,
  responseBytes: number,
): Promise<void> {
  try {
    await db.insert(auditEvents).values({
      userId,
      actorUserId: userId,
      eventType: AUDIT_EVENT_TYPES.pluginProxyFetch,
      ip: request.ip ?? null,
      userAgent: userAgentOf(request),
      metadata: {
        pluginId,
        origin,
        method,
        status,
        durationMs: Date.now() - startedAtMs,
        responseBytes,
      },
    });
  } catch (error) {
    // The fetch answer itself is the response; a failed audit
    // write must not turn a 200 (or a 502/504) into a 503.
    // The failure is not silent any more (review N6): it is
    // logged with the event type only, never the URL, query,
    // headers, or body.
    request.log.warn(
      { event: AUDIT_EVENT_TYPES.pluginProxyFetch, err: error },
      'audit write failed',
    );
  }
}

async function recordSsrfRejected(
  db: Database,
  request: FastifyRequest,
  userId: string,
  pluginId: string,
  origin: string,
  reason: string,
): Promise<void> {
  try {
    await db.insert(auditEvents).values({
      userId,
      actorUserId: userId,
      eventType: AUDIT_EVENT_TYPES.pluginProxySsrfRejected,
      ip: request.ip ?? null,
      userAgent: userAgentOf(request),
      metadata: { pluginId, origin, reason },
    });
  } catch (error) {
    // The refusal itself is the answer; a failed audit write
    // must not turn a 403 into a 503. The failure is logged
    // with the event type only (review N6), never the URL,
    // query, headers, or body.
    request.log.warn(
      { event: AUDIT_EVENT_TYPES.pluginProxySsrfRejected, err: error },
      'audit write failed',
    );
  }
}

export async function registerPluginNetworkRoutes(
  app: FastifyInstance,
  deps: PluginNetworkRouteDeps,
): Promise<void> {
  const killSwitchPreHandler = createPluginKillSwitchPreHandler(deps.db);
  const nowMs = (): number => deps.auth?.clock() ?? Date.now();

  app.post(
    PLUGIN_NETWORK_FETCH_PATH,
    {
      config: { requiresAuth: true },
      preHandler: [killSwitchPreHandler],
      bodyLimit: PLUGIN_NETWORK_FETCH_BODY_LIMIT_BYTES,
    },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const parsed = parseNetworkFetchBody(request.body);
      const db = requireDb(deps.db);
      const startedAtMs = Date.now();
      try {
        const control = await readControl(db);
        enforceControl(control);
        await requireInstalled(db, principal.userId, parsed.pluginId);
        const grantedOrigins = await readGrantedOrigins(
          db,
          principal.userId,
          parsed.workspaceId,
          parsed.pluginId,
          parsed.target.origin,
        );
        // SSRF guard: resolve all addresses, refuse whole when
        // any is non-global. A refusal counts toward the
        // probing bucket and is audited; a probing denial
        // answers 429 instead of 403.
        let addresses: string[];
        try {
          addresses = await resolveValidatedAddresses(parsed.target.hostname, deps.resolveAddresses);
        } catch (error) {
          if (error instanceof ApiError && (error.code as string) === 'ssrf_rejected') {
            const reason =
              typeof error.details['reason'] === 'string' ? error.details['reason'] : 'non_global_address';
            const { store, authSecret } = requireProxyStore(deps);
            const probing = await checkAndCountPluginProxyProbing({
              store,
              pluginId: parsed.pluginId,
              authSecret,
              nowMs: nowMs(),
            });
            await recordSsrfRejected(
              db,
              request,
              principal.userId,
              parsed.pluginId,
              parsed.target.origin,
              reason,
            );
            if (!probing.allowed) {
              throw ApiError.rateLimited('Too many requests.');
            }
          }
          throw error;
        }
        const workspaceKey = await resolveMeterWorkspaceKey(deps.resolveIdentity, principal);
        const { store, authSecret } = requireProxyStore(deps);
        const fetchDecision = await checkAndCountPluginProxyFetch({
          store,
          pluginId: parsed.pluginId,
          workspaceId: workspaceKey,
          authSecret,
          nowMs: nowMs(),
        });
        if (!fetchDecision.allowed) {
          throw ApiError.rateLimited('Too many requests.');
        }
        if (!tryAcquireConcurrency(parsed.pluginId)) {
          throw ApiError.rateLimited('Too many requests.');
        }
        try {
          const result = await fetchPluginNetwork({
            url: parsed.target.url,
            method: parsed.method,
            headers: parsed.headers,
            body: parsed.body,
            timeoutMs: parsed.timeoutMs,
            grantedOrigins,
            dispatcher: deps.fetchUpstream ?? pinnedHttpsDispatcher,
            resolveAddresses: deps.resolveAddresses,
            initialAddresses: addresses,
          });
          // Audit first: this fetch reached the upstream, so
          // it is recorded even when the egress check below
          // refuses it and the body is discarded.
          await recordProxyFetch(
            db,
            request,
            principal.userId,
            parsed.pluginId,
            parsed.target.origin,
            parsed.method,
            result.status,
            startedAtMs,
            result.responseBytes,
          );
          const egressDecision = await checkAndCountPluginProxyEgress({
            store,
            pluginId: parsed.pluginId,
            workspaceId: workspaceKey,
            responseBytes: result.responseBytes,
            authSecret,
            nowMs: nowMs(),
          });
          if (!egressDecision.allowed) {
            throw ApiError.rateLimited('Too many requests.');
          }
          return successEnvelope({
            url: result.url,
            status: result.status,
            headers: result.headers,
            body: result.body,
          });
        } catch (error) {
          if (error instanceof PluginNetworkUpstreamError) {
            await recordProxyFetch(
              db,
              request,
              principal.userId,
              parsed.pluginId,
              parsed.target.origin,
              parsed.method,
              error.upstreamStatus,
              startedAtMs,
              error.responseBytes,
            );
            throw error;
          }
          if (error instanceof PluginNetworkRedirectHopError) {
            // A guard refusal on a redirect hop (review N2).
            // An SSRF refusal is audited with the refused
            // hop's own origin, not the first hop's origin,
            // and writes only the SSRF audit (desain E4 seksi
            // 2.9). Any other redirect-hop failure (DNS,
            // shape, grant) writes the fetch audit, because
            // the first hop already reached the upstream
            // (desain E4 seksi 2.7 butir 11): the status and
            // bytes are those of the responses received
            // before the failure.
            const reason =
              typeof error.details['reason'] === 'string' ? error.details['reason'] : 'non_global_address';
            if ((error.code as string) === 'ssrf_rejected') {
              const probing = await checkAndCountPluginProxyProbing({
                store,
                pluginId: parsed.pluginId,
                authSecret,
                nowMs: nowMs(),
              });
              await recordSsrfRejected(
                db,
                request,
                principal.userId,
                parsed.pluginId,
                error.hopOrigin ?? parsed.target.origin,
                reason,
              );
              if (!probing.allowed) {
                throw ApiError.rateLimited('Too many requests.');
              }
            } else {
              await recordProxyFetch(
                db,
                request,
                principal.userId,
                parsed.pluginId,
                parsed.target.origin,
                parsed.method,
                error.lastUpstreamStatus,
                startedAtMs,
                error.lastUpstreamBytes,
              );
            }
          }
          throw error;
        } finally {
          releaseConcurrency(parsed.pluginId);
        }
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
