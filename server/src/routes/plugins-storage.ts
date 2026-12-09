// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin storage routes of E3 (AD-1217, desain E3 seksi 2, rank
// 163). They follow the AD-1193 pattern: route file here,
// registration adapter in plugins-storage.registration.ts, rank
// 163, requiresAuth true, standard envelope.
//
//   GET    /api/plugins/{pluginId}/storage/{key}
//   PUT    /api/plugins/{pluginId}/storage/{key}
//   DELETE /api/plugins/{pluginId}/storage/{key}
//
// The {key} path segment is the broker composite key, not the raw
// key: `device:{pluginId}:{rawKey}` or
// `workspace:{opaqueWorkspaceId}:{pluginId}:{rawKey}` (broker.ts
// storageKey). The server parses it, requires the pluginId
// segment to equal the path pluginId, requires the raw key to
// match the broker pattern, and DISCARDS the opaque workspace
// segment, replacing it with the workspace UUID from the session
// identity (desain E3 seksi 2.5 butir 3 and 6). The canonical
// key in responses is rebuilt from the principal, the path, and
// the resolved identity; a client prefix is never trusted.
//
// Order of checks (desain E3 seksi 2.6 butir 4, binding):
// 0. Global auth hook (session + Origin + CSRF) runs first.
// 1. Kill-switch preHandler (shared guard): 503 plugin_disabled
//    while the switch is active, before the handler runs.
// 2. Parse pluginId and the composite key: 400 validation_failed
//    on a bad shape.
// 3. Second-layer kill-switch check in the handler: 503
//    plugin_disabled, same as the E1 mutation routes.
// 4. Phase gate: 403 plugin_phase_off while the phase is below
//    p2 (off or p1). The gate is checked before the plugin row
//    is read, so the installed state does not leak while the
//    gate is closed.
// 5. Plugin row for this user: 404 not_found when not installed.
// 6. Workspace canonicalization from the session identity
//    (workspace scope only; device scope needs no identity).
//    A null identity answers the generic 404 (AD-08); an
//    unwired resolver answers 503 (roots.ts).
// 7. Operation plus quota check in one transaction (the install
//    row is locked FOR UPDATE, so concurrent PUTs for one plugin
//    serialize; a conflicting PUT on the same key also locks
//    that key row). A quota failure rolls the transaction back,
//    so nothing is written.
// 8. 200.
//
// Quotas (desain E3 seksi 2.4, canonical size in every case the
// UTF-8 bytes of value::text from jsonb, measured in SQL, never
// a client JSON.stringify length): 1 MiB per value, 5 MiB total
// per plugin across both scopes, at most 1000 keys per plugin.
// A PUT over a byte quota answers 413 payload_too_large with
// details.pluginError 'QuotaExceeded' (the import precedent);
// the 1001st key answers 409 key_limit with details.reason
// 'key_limit'. PUT bodyLimit is 2 MiB (1 MiB value plus JSON
// escaping overhead).
//
// GET and DELETE on a missing key answer 200 { found: false }
// and 200 { removed: false }, not 404 (desain E3 seksi 2.6
// butir 1): the broker reads and deletes without a prior
// existence check. There is no expectedRevision: PUT overwrites
// unconditionally and revision rises by 1 per PUT (1 on
// creation). There is NO server enablement check for storage
// (desain E3 seksi 2.5 butir 4, a recorded gap that closes when
// F4 lands); do not add one silently.
//
// Audit (desain E3 seksi 2.9): plugin_storage_removed on a
// DELETE that removed a row, plugin_storage_quota_exceeded on a
// PUT refused for quota. plugin_storage_set is NOT audited per
// call. A storage VALUE never enters audit metadata. GET is not
// audited (a read is not a mutation, E2 precedent).
//
// D-4 meter attach point (S3, desain E3 seksi 9): the AD-1192
// rate-limit meter (60/min per plugin, 240/min per workspace,
// window 60 seconds, Retry-After 60, egress 20/80 MiB/min)
// attaches on these three routes, after auth and the
// kill-switch preHandler, keyed by request.params pluginId and
// the session workspace. The meter itself lives in
// middleware/plugin-meter.ts and is supplied through the
// optional deps.meter (production registration always supplies
// it); this file defines no meter itself.
//
// Auth: cookie session like every browser route. Every query is
// filtered by the user_id of the principal; a plugin installed
// by another user answers 404, not 403, so its existence does
// not leak. No E3 route executes anything (AD-14): values are
// data, never evaluated as code.

import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AUDIT_EVENT_TYPES } from '../auth/values.js';
import type { Database } from '../db/index.js';
import { auditEvents, pluginControl, pluginInstalls, pluginStorage } from '../db/schema/index.js';
import { getPrincipal, type SessionPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import { requireWorkspaceIdentity } from '../services/workspace/roots.js';
import type { WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';
import { createPluginKillSwitchPreHandler } from './plugins-kill-switch-guard.js';
import type { PluginMeter } from '../middleware/plugin-meter.js';

export const PLUGIN_STORAGE_PATH = '/api/plugins/:pluginId/storage/:key';

// Quotas (desain E3 seksi 2.4). Byte counts are canonical jsonb
// sizes (see canonicalJsonbByteLength); these constants are the
// limits only, never a measure computed in JavaScript.
export const STORAGE_VALUE_MAX_BYTES = 1 * 1024 * 1024;
export const STORAGE_PLUGIN_TOTAL_MAX_BYTES = 5 * 1024 * 1024;
export const STORAGE_MAX_KEYS_PER_PLUGIN = 1000;
export const STORAGE_PUT_BODY_LIMIT_BYTES = 2 * 1024 * 1024;

// Raw-key pattern from the broker (broker.ts storageKey).
export const STORAGE_RAW_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface PluginStorageRouteDeps {
  // Drizzle handle, or null when no DATABASE_URL is configured.
  // Null fails closed with 503 per request, mirroring the
  // host-install routes: the routes stay registered so the route
  // census is stable across boot variants.
  db: Database | null;
  // Session-to-workspace identity resolver. Absent when no
  // DATABASE_URL is configured; a workspace-scope call then
  // fails closed with 503, a device-scope call never needs it.
  resolveIdentity?: WorkspaceIdentityResolver;
  // D-4 rate-limit meter (E3 integration, desain E3 seksi 9).
  // Optional: production registration always supplies it;
  // direct route registration without it (route specs) runs
  // unmetered, the search checkFuzzyRateLimit precedent.
  meter?: PluginMeter;
}

export type StorageScope = 'device' | 'workspace';

export interface ParsedStorageKey {
  scope: StorageScope;
  rawKey: string;
}

// Phases in order (desain E3 seksi 8 butir 1). 'p3' is reserved
// for E4 and cannot exist yet under the 0013 check, but the
// helper already treats it as at least p2, so the gate never
// needs a second edit when E4 widens the constraint.
const PHASE_ORDER = ['off', 'p1', 'p2', 'p3'] as const;

export function isPhaseAtLeastP2(phase: string): boolean {
  return (PHASE_ORDER as readonly string[]).indexOf(phase) >= 2;
}

// E4 gate helper (desain E4 seksi 4.2): the network proxy route
// requires at least p3. Same PHASE_ORDER, one home for the phase
// helpers so no other route redefines the order.
export function isPhaseAtLeastP3(phase: string): boolean {
  return (PHASE_ORDER as readonly string[]).indexOf(phase) >= 3;
}

// Rebuild the canonical composite key from the principal, the
// path, and the resolved identity. The opaque client workspace
// segment never survives into this form.
export function canonicalStorageKey(
  pluginId: string,
  scope: StorageScope,
  workspaceId: string,
  rawKey: string,
): string {
  return scope === 'device'
    ? `device:${pluginId}:${rawKey}`
    : `workspace:${workspaceId}:${pluginId}:${rawKey}`;
}

// Parse the broker composite key. The pluginId segment must
// equal the path pluginId, the raw key must match the broker
// pattern, and the opaque workspace segment (workspace scope)
// is validated for shape only and then discarded: the caller
// replaces it with the session identity workspace UUID.
export function parseCompositeStorageKey(pluginId: string, compositeKey: string): ParsedStorageKey {
  const parts = compositeKey.split(':');
  if (parts[0] === 'device' && parts.length === 3 && parts[1] === pluginId) {
    const rawKey = parts[2] as string;
    if (STORAGE_RAW_KEY_PATTERN.test(rawKey)) {
      return { scope: 'device', rawKey };
    }
  }
  if (parts[0] === 'workspace' && parts.length === 4 && parts[2] === pluginId) {
    const rawKey = parts[3] as string;
    if (STORAGE_RAW_KEY_PATTERN.test(rawKey)) {
      return { scope: 'workspace', rawKey };
    }
  }
  throw ApiError.validation('The storage key is not valid.', { field: 'key' });
}

function requireDb(db: Database | null): Database {
  if (db === null) {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  return db;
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
    'Plugin storage is not available while the plugin phase is below p2.',
  );
}

function quotaExceededError(attemptedBytes: number): ApiError {
  return new ApiError(413, 'payload_too_large', 'The plugin storage quota is exceeded.', {
    details: { pluginError: 'QuotaExceeded', attemptedBytes },
  });
}

function keyLimitError(): ApiError {
  return new ApiError(409, 'key_limit', 'The plugin storage key limit is reached.', {
    details: { reason: 'key_limit' },
  });
}

function parsePluginId(params: unknown): string {
  const pluginId =
    typeof params === 'object' && params !== null
      ? (params as Record<string, unknown>)['pluginId']
      : undefined;
  if (typeof pluginId !== 'string' || pluginId === '') {
    throw ApiError.validation('The pluginId path is required.', {
      field: 'pluginId',
    });
  }
  return pluginId;
}

function parseKeyParam(params: unknown): string {
  const key =
    typeof params === 'object' && params !== null
      ? (params as Record<string, unknown>)['key']
      : undefined;
  if (typeof key !== 'string' || key === '') {
    throw ApiError.validation('The storage key path is required.', {
      field: 'key',
    });
  }
  return key;
}

function userAgentOf(request: FastifyRequest): string | null {
  const value = request.headers['user-agent'];
  return typeof value === 'string' ? value : null;
}

// A JSON value as delivered by the HTTP JSON parser: finite
// numbers only, no functions, symbols, bigint, or undefined.
// The node cap bounds pathological nesting; the walk is
// iterative, so deep nesting cannot overflow the call stack.
// JSON.parse already guarantees the shape is JSON, but a number
// such as 1e999 parses to Infinity, which jsonb would refuse.
function assertJsonValue(value: unknown): void {
  const pending: unknown[] = [value];
  let inspected = 0;
  while (pending.length > 0) {
    const candidate = pending.pop();
    inspected += 1;
    if (inspected > 100_000) {
      throw ApiError.validation('The value is too large.', { field: 'value' });
    }
    if (candidate === null || typeof candidate === 'string' || typeof candidate === 'boolean') {
      continue;
    }
    if (typeof candidate === 'number') {
      if (!Number.isFinite(candidate)) {
        throw ApiError.validation('The value must be a finite JSON value.', { field: 'value' });
      }
      continue;
    }
    if (Array.isArray(candidate)) {
      pending.push(...candidate);
      continue;
    }
    if (typeof candidate === 'object') {
      pending.push(...Object.values(candidate as Record<string, unknown>));
      continue;
    }
    throw ApiError.validation('The value must be a JSON value.', { field: 'value' });
  }
}

// Canonical byte size: UTF-8 bytes of value::text from jsonb,
// measured by Postgres itself (desain E3 seksi 2.4, T12). The
// JavaScript JSON.stringify length is never used as the
// enforcement measure: jsonb normalizes numbers and spacing, so
// the two can differ at the boundary. valueJson is the
// JSON.stringify of the value, passed in so the caller can reuse
// the same string for the jsonb write below.
async function canonicalJsonbByteLength(db: Database, valueJson: string): Promise<number> {
  let size: unknown;
  try {
    const result = (await db.execute(
      sql`SELECT octet_length((${valueJson}::jsonb)::text) AS "size"`,
    )) as unknown as { rows?: Array<{ size?: unknown }> };
    size = result.rows?.[0]?.size;
  } catch {
    throw ApiError.validation('The value is not valid JSON.', { field: 'value' });
  }
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
    throw ApiError.serviceUnavailable('The plugin store is not available.');
  }
  return size;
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

// Second-layer enforcement (the preHandler is the first layer):
// refuse before touching any plugin row. A missing control row
// reads as phase 'off' with the switch inactive, the migration
// default (desain E1 seksi 6).
function enforceControl(control: ControlRow | undefined): void {
  if (control?.killSwitchActive === true) {
    throw pluginDisabledError();
  }
  if (!isPhaseAtLeastP2(control?.phase ?? 'off')) {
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

// Canonical workspace id for the parsed key. Device scope needs
// no identity; workspace scope resolves it from the session
// (requireWorkspaceIdentity: 404 generic on a null identity,
// 503 on an unwired resolver). The opaque client segment was
// already discarded by parseCompositeStorageKey.
async function resolveCanonicalWorkspaceId(
  deps: PluginStorageRouteDeps,
  principal: SessionPrincipal,
  parsed: ParsedStorageKey,
): Promise<string> {
  if (parsed.scope === 'device') {
    return '';
  }
  const identity = await requireWorkspaceIdentity(principal, deps.resolveIdentity);
  return identity.workspaceId;
}

async function recordQuotaExceeded(
  db: Database,
  request: FastifyRequest,
  userId: string,
  pluginId: string,
  scope: StorageScope,
  canonicalKey: string,
  attemptedBytes: number,
): Promise<void> {
  try {
    await db.insert(auditEvents).values({
      userId,
      actorUserId: userId,
      eventType: AUDIT_EVENT_TYPES.pluginStorageQuotaExceeded,
      ip: request.ip ?? null,
      userAgent: userAgentOf(request),
      metadata: { pluginId, scope, key: canonicalKey, attemptedBytes },
    });
  } catch {
    // The quota refusal itself is the answer; a failed audit
    // write must not turn a 413 into a 503.
  }
}

export async function registerPluginStorageRoutes(
  app: FastifyInstance,
  deps: PluginStorageRouteDeps,
): Promise<void> {
  const killSwitchPreHandler = createPluginKillSwitchPreHandler(deps.db);
  // D-4 meter (desain E3 seksi 9): after the kill-switch
  // preHandler, before the handler; the egress onSend hook
  // counts the serialized response bytes.
  const meter = deps.meter;
  const meterPreHandler = meter === undefined ? [] : [meter.preHandler];
  const meterOnSend = meter === undefined ? {} : { onSend: [meter.onSend] };

  app.get(
    PLUGIN_STORAGE_PATH,
    {
      config: { requiresAuth: true },
      preHandler: [killSwitchPreHandler, ...meterPreHandler],
      ...meterOnSend,
    },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const pluginId = parsePluginId(request.params);
      const parsed = parseCompositeStorageKey(pluginId, parseKeyParam(request.params));
      const db = requireDb(deps.db);
      try {
        const control = await readControl(db);
        enforceControl(control);
        await requireInstalled(db, principal.userId, pluginId);
        const workspaceId = await resolveCanonicalWorkspaceId(deps, principal, parsed);
        let row;
        try {
          [row] = await db
            .select()
            .from(pluginStorage)
            .where(
              and(
                eq(pluginStorage.userId, principal.userId),
                eq(pluginStorage.pluginId, pluginId),
                eq(pluginStorage.scope, parsed.scope),
                eq(pluginStorage.workspaceId, workspaceId),
                eq(pluginStorage.key, parsed.rawKey),
              ),
            )
            .limit(1);
        } catch {
          throw ApiError.serviceUnavailable('The plugin store is not available.');
        }
        if (row === undefined) {
          return successEnvelope({ found: false });
        }
        return successEnvelope({ found: true, value: row.value, revision: row.revision });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  app.put(
    PLUGIN_STORAGE_PATH,
    {
      config: { requiresAuth: true },
      preHandler: [killSwitchPreHandler, ...meterPreHandler],
      bodyLimit: STORAGE_PUT_BODY_LIMIT_BYTES,
      ...meterOnSend,
    },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const pluginId = parsePluginId(request.params);
      const compositeKey = parseKeyParam(request.params);
      const parsed = parseCompositeStorageKey(pluginId, compositeKey);
      const db = requireDb(deps.db);
      // The body pluginId/key echoes, when present, must match
      // the path; when absent they are simply not echoed. The
      // value itself is validated as a finite JSON value.
      let value: unknown;
      let workspaceId = '';
      let canonicalKey = '';
      let attemptedBytes = 0;
      try {
        const body = request.body;
        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
          throw ApiError.validation('The request body must be an object.', { field: 'body' });
        }
        const record = body as Record<string, unknown>;
        if (!('value' in record)) {
          throw ApiError.validation('The value field is required.', { field: 'value' });
        }
        if (record['pluginId'] !== undefined && record['pluginId'] !== pluginId) {
          throw ApiError.validation('The pluginId body does not match the path.', {
            field: 'pluginId',
          });
        }
        if (record['key'] !== undefined && record['key'] !== compositeKey) {
          throw ApiError.validation('The key body does not match the path.', { field: 'key' });
        }
        value = record['value'];
        assertJsonValue(value);
        const valueJson = JSON.stringify(value);
        if (valueJson === undefined) {
          throw ApiError.validation('The value must be a JSON value.', { field: 'value' });
        }
        const control = await readControl(db);
        enforceControl(control);
        await requireInstalled(db, principal.userId, pluginId);
        workspaceId = await resolveCanonicalWorkspaceId(deps, principal, parsed);
        canonicalKey = canonicalStorageKey(pluginId, parsed.scope, workspaceId, parsed.rawKey);
        attemptedBytes = await canonicalJsonbByteLength(db, valueJson);
        if (attemptedBytes > STORAGE_VALUE_MAX_BYTES) {
          throw quotaExceededError(attemptedBytes);
        }
        const revision = await db.transaction(async (tx) => {
          // Lock the install row first (T7 pattern): every
          // storage write for one plugin serializes here, so
          // two concurrent PUTs cannot both pass the quota
          // check against the same pre-write total.
          const [installRow] = await tx
            .select({ id: pluginInstalls.id })
            .from(pluginInstalls)
            .where(
              and(
                eq(pluginInstalls.userId, principal.userId),
                eq(pluginInstalls.pluginId, pluginId),
              ),
            )
            .limit(1)
            .for('update');
          if (installRow === undefined) {
            throw ApiError.notFound('The plugin is not installed.');
          }
          const [existing] = await tx
            .select({
              id: pluginStorage.id,
              revision: pluginStorage.revision,
              size: sql<number>`octet_length(${pluginStorage.value}::text)`,
            })
            .from(pluginStorage)
            .where(
              and(
                eq(pluginStorage.userId, principal.userId),
                eq(pluginStorage.pluginId, pluginId),
                eq(pluginStorage.scope, parsed.scope),
                eq(pluginStorage.workspaceId, workspaceId),
                eq(pluginStorage.key, parsed.rawKey),
              ),
            )
            .limit(1)
            .for('update');
          if (existing === undefined) {
            const [countRow] = await tx
              .select({ count: sql<number>`count(*)::int` })
              .from(pluginStorage)
              .where(
                and(
                  eq(pluginStorage.userId, principal.userId),
                  eq(pluginStorage.pluginId, pluginId),
                ),
              );
            if ((countRow?.count ?? 0) >= STORAGE_MAX_KEYS_PER_PLUGIN) {
              throw keyLimitError();
            }
          }
          const [totalRow] = await tx
            .select({
              total: sql<number>`coalesce(sum(octet_length(${pluginStorage.value}::text)), 0)::int`,
            })
            .from(pluginStorage)
            .where(
              and(
                eq(pluginStorage.userId, principal.userId),
                eq(pluginStorage.pluginId, pluginId),
              ),
            );
          const totalBefore = totalRow?.total ?? 0;
          const totalAfter = totalBefore - (existing?.size ?? 0) + attemptedBytes;
          if (totalAfter > STORAGE_PLUGIN_TOTAL_MAX_BYTES) {
            throw quotaExceededError(attemptedBytes);
          }
          if (existing === undefined) {
            const [inserted] = await tx
              .insert(pluginStorage)
              .values({
                userId: principal.userId,
                pluginId,
                scope: parsed.scope,
                workspaceId,
                key: parsed.rawKey,
                // Written as a jsonb cast of the JSON text, not
                // as a driver value: Drizzle maps a JavaScript
                // null to SQL NULL, but a stored JSON null must
                // be the jsonb value 'null' in a NOT NULL column.
                value: sql`${valueJson}::jsonb`,
                revision: 1,
              })
              .returning({ revision: pluginStorage.revision });
            if (inserted === undefined) {
              throw ApiError.serviceUnavailable('The plugin store is not available.');
            }
            return inserted.revision;
          }
          const [updated] = await tx
            .update(pluginStorage)
            .set({ value: sql`${valueJson}::jsonb`, revision: existing.revision + 1 })
            .where(eq(pluginStorage.id, existing.id))
            .returning({ revision: pluginStorage.revision });
          if (updated === undefined) {
            throw ApiError.serviceUnavailable('The plugin store is not available.');
          }
          return updated.revision;
        });
        return successEnvelope({
          pluginId,
          key: canonicalKey,
          scope: parsed.scope,
          revision,
        });
      } catch (error) {
        if (error instanceof ApiError) {
          if (
            error.code === 'payload_too_large' &&
            (error.details['pluginError'] as unknown) === 'QuotaExceeded' &&
            canonicalKey !== ''
          ) {
            await recordQuotaExceeded(
              db,
              request,
              principal.userId,
              pluginId,
              parsed.scope,
              canonicalKey,
              attemptedBytes,
            );
          }
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  app.delete(
    PLUGIN_STORAGE_PATH,
    {
      config: { requiresAuth: true },
      preHandler: [killSwitchPreHandler, ...meterPreHandler],
      ...meterOnSend,
    },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const pluginId = parsePluginId(request.params);
      const parsed = parseCompositeStorageKey(pluginId, parseKeyParam(request.params));
      const db = requireDb(deps.db);
      try {
        const control = await readControl(db);
        enforceControl(control);
        await requireInstalled(db, principal.userId, pluginId);
        const workspaceId = await resolveCanonicalWorkspaceId(deps, principal, parsed);
        const canonicalKey = canonicalStorageKey(
          pluginId,
          parsed.scope,
          workspaceId,
          parsed.rawKey,
        );
        const removed = await db.transaction(async (tx) => {
          const [existing] = await tx
            .select({ id: pluginStorage.id })
            .from(pluginStorage)
            .where(
              and(
                eq(pluginStorage.userId, principal.userId),
                eq(pluginStorage.pluginId, pluginId),
                eq(pluginStorage.scope, parsed.scope),
                eq(pluginStorage.workspaceId, workspaceId),
                eq(pluginStorage.key, parsed.rawKey),
              ),
            )
            .limit(1)
            .for('update');
          if (existing === undefined) {
            return false;
          }
          await tx.delete(pluginStorage).where(eq(pluginStorage.id, existing.id));
          await tx.insert(auditEvents).values({
            userId: principal.userId,
            actorUserId: principal.userId,
            eventType: AUDIT_EVENT_TYPES.pluginStorageRemoved,
            ip: request.ip ?? null,
            userAgent: userAgentOf(request),
            metadata: { pluginId, scope: parsed.scope, key: canonicalKey },
          });
          return true;
        });
        return successEnvelope({ pluginId, key: canonicalKey, removed });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
