// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// GET /api/plugins/{pluginId}/locale and
// GET /api/plugins/{pluginId}/resources: the package routes of E3
// (desain E3 seksi 3.4, draf AD-1217). They follow the AD-1193
// pattern: route file here, registration adapter in
// plugins-package.registration.ts, rank 164,
// requiresAuth true, standard envelope.
//
// Locale request: GET /api/plugins/{pluginId}/locale with required
// query locale, expectedVersion, expectedContentHash. Response
// 200 { messages } from the locale column of the active row, or
// { messages: null } when the plugin has no such locale; the
// caller already handles null with ?? {} (localization.ts).
// A pending activation is never served: the locale is read from
// the active row, not the staged package (preseden entry E2).
//
// Resources request: GET /api/plugins/{pluginId}/resources with
// required query path, expectedVersion, expectedContentHash.
// Response 200 { base64 } where path is exactly one key of the
// resources map of the active row (written by the E3 import from
// manifest.resources). Any other path answers 404 not_found
// with details.reason 'resource_not_found'; a path with '..', a
// leading '/', or a backslash answers 400 validation_failed.
//
// Order of checks (desain E3 seksi 3.7 butir 7, adapted to the
// package routes):
// 0. Global auth hook (session + Origin + CSRF) runs first.
// 1. Kill-switch preHandler (shared guard): 503 plugin_disabled
//    while the switch is active, before the handler runs.
// 2. Parse pluginId and the three query guards: 400
//    validation_failed with details.field on a missing or empty
//    value.
// 3. Second-layer kill-switch check in the handler: 503
//    plugin_disabled, same as the E1 mutation routes.
// 4. Phase gate: 403 plugin_phase_off while the phase is below
//    p2 (isPhaseAtLeastP2, shared with the storage routes).
//    The gate is checked before the plugin row is read, so the
//    installed state does not leak while the gate is closed.
// 5. Plugin row for this user: 404 not_found when not installed.
// 6. Locale: guard mismatch 409 revision_conflict with
//    details.reason 'version_mismatch' or 'hash_mismatch', then
//    the locale map (500 internal_error when a stored map value
//    is not a string: corrupt data, never served half-parsed).
//    Resources: unknown path 404 resource_not_found, then the
//    same guard mismatch 409, then { base64 }.
//
// Enablement is NOT checked by the server for locale or
// resources (desain E3 seksi 3.4, putusan eksplisit; preseden
// entry E2). Only the phase and the kill switch are enforced.
// Do not add an enablement check here silently.
//
// Usage is NOT built (desain E3 seksi 3.4): the command
// plugin_read_usage stays a declaration without a handler.
//
// Rate-limit meter (desain E3 seksi 6 R7, plafon AD-1192 D-4):
// the meter is attached by the integration step (S3) as an
// extra preHandler on these two routes, after the kill-switch
// preHandler. The attach point is this file's register function:
// each app.get call below takes its preHandler array there, so
// the meter slots into the same array without touching handler
// logic. No meter lives in this file.
//
// Auth: cookie session like every browser route (session + Origin
// + CSRF through the global hook). Every query is filtered by the
// user_id of the principal; a plugin installed by another user
// answers 404, not 403, so its existence does not leak.
//
// No audit event: reading locale or resources is not a mutation,
// same as entry E2. Fail closed (desain E1 seksi 6): a null
// database handle or a failed read answers 503
// service_unavailable. No E3 route executes anything (AD-14):
// these routes only return stored text.

import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import { pluginControl, pluginInstalls } from '../db/schema/index.js';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import { createPluginKillSwitchPreHandler } from './plugins-kill-switch-guard.js';
import type { PluginMeter } from '../middleware/plugin-meter.js';
import { isPhaseAtLeastP2 } from './plugins-storage.js';

export const PLUGIN_LOCALE_PATH = '/api/plugins/:pluginId/locale';
export const PLUGIN_RESOURCES_PATH = '/api/plugins/:pluginId/resources';

export interface PluginPackageRouteDeps {
  // Drizzle handle, or null when no DATABASE_URL is configured.
  // Null fails closed with 503 per request, mirroring the
  // host-install routes: the route stays registered so the route
  // census is stable across boot variants.
  db: Database | null;
  // D-4 rate-limit meter (E3 integration, desain E3 seksi 9).
  // Optional: production registration always supplies it;
  // direct route registration without it (route specs) runs
  // unmetered, the search checkFuzzyRateLimit precedent.
  meter?: PluginMeter;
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

function pluginPhaseOffError(route: 'locale' | 'resources'): ApiError {
  return new ApiError(
    403,
    'plugin_phase_off',
    `Plugin ${route} is not available while the plugin phase is below p2.`,
  );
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

function queryRecord(query: unknown): Record<string, unknown> {
  return typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {};
}

function parseRequiredQuery(query: unknown, field: string): string {
  const value = queryRecord(query)[field];
  if (typeof value !== 'string' || value === '') {
    throw ApiError.validation(`The ${field} query is required.`, {
      field,
    });
  }
  return value;
}

function parseGuards(query: unknown): {
  expectedVersion: string;
  expectedContentHash: string;
} {
  return {
    expectedVersion: parseRequiredQuery(query, 'expectedVersion'),
    expectedContentHash: parseRequiredQuery(query, 'expectedContentHash'),
  };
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

function enforceControl(control: ControlRow | undefined, route: 'locale' | 'resources'): void {
  if (control?.killSwitchActive === true) {
    throw pluginDisabledError();
  }
  if (!isPhaseAtLeastP2(control?.phase ?? 'off')) {
    throw pluginPhaseOffError(route);
  }
}

type PluginRow = typeof pluginInstalls.$inferSelect;

async function requirePluginRow(
  db: Database,
  userId: string,
  pluginId: string,
): Promise<PluginRow> {
  let row: PluginRow | undefined;
  try {
    [row] = await db
      .select()
      .from(pluginInstalls)
      .where(
        and(eq(pluginInstalls.userId, userId), eq(pluginInstalls.pluginId, pluginId)),
      )
      .limit(1);
  } catch {
    throw ApiError.serviceUnavailable('The plugin store is not available.');
  }
  if (row === undefined) {
    throw ApiError.notFound('The plugin is not installed.');
  }
  return row;
}

function checkGuards(
  row: PluginRow,
  guards: { expectedVersion: string; expectedContentHash: string },
): void {
  if (row.version !== guards.expectedVersion) {
    throw ApiError.revisionConflict(
      {
        reason: 'version_mismatch',
        expectedVersion: guards.expectedVersion,
        currentVersion: row.version,
      },
      { status: 409 },
      'The installed plugin version does not match the requested version.',
    );
  }
  if (row.contentHash !== guards.expectedContentHash) {
    throw ApiError.revisionConflict(
      {
        reason: 'hash_mismatch',
        expectedContentHash: guards.expectedContentHash,
        currentContentHash: row.contentHash,
      },
      { status: 409 },
      'The installed plugin content hash does not match the requested content hash.',
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate the stored locale map for one locale name. The import
 * stores locale[localeName] as the parsed JSON of the locale
 * file, so the value must be a record of string messages. Any
 * other shape is corrupt stored data: 500, never a partial map.
 */
function messagesForLocale(
  locale: Record<string, unknown> | null,
  localeName: string,
): Record<string, string> | null {
  if (locale === null) {
    return null;
  }
  const messages = locale[localeName];
  if (messages === undefined) {
    return null;
  }
  if (!isRecord(messages)) {
    throw ApiError.internalError('The stored plugin locale is not valid.');
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(messages)) {
    if (typeof value !== 'string') {
      throw ApiError.internalError('The stored plugin locale is not valid.');
    }
    result[key] = value;
  }
  return result;
}

/**
 * Validate the stored resources map. The import stores
 * resources as a record of normalized path to base64 text, so
 * every value must be a string. Any other shape is corrupt
 * stored data: 500, never a partial map.
 */
function resourcesMapOf(row: PluginRow): Record<string, string> | null {
  const resources = row.resources;
  if (resources === null || resources === undefined) {
    return null;
  }
  if (!isRecord(resources)) {
    throw ApiError.internalError('The stored plugin resources are not valid.');
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(resources)) {
    if (typeof value !== 'string') {
      throw ApiError.internalError('The stored plugin resources are not valid.');
    }
    result[key] = value;
  }
  return result;
}

function parseResourcePath(query: unknown): string {
  const path = parseRequiredQuery(query, 'path');
  // A resource path must name a stored key exactly. Traversal,
  // a leading slash, and backslashes never name one: 400.
  if (
    path.includes('\\') ||
    path.startsWith('/') ||
    path.split('/').some((segment) => segment === '..' || segment === '')
  ) {
    throw ApiError.validation('The resource path is not valid.', {
      field: 'path',
    });
  }
  return path;
}

export async function registerPluginPackageRoutes(
  app: FastifyInstance,
  deps: PluginPackageRouteDeps,
): Promise<void> {
  // Rate-limit meter attach point (S3 integration): the D-4
  // meter preHandler slots into each preHandler array below,
  // after createPluginKillSwitchPreHandler, without touching
  // the handlers. The egress onSend hook counts the serialized
  // response bytes.
  const killSwitchPreHandler = createPluginKillSwitchPreHandler(deps.db);
  const meter = deps.meter;
  const meterPreHandler = meter === undefined ? [] : [meter.preHandler];
  const meterOnSend = meter === undefined ? {} : { onSend: [meter.onSend] };

  app.get(
    PLUGIN_LOCALE_PATH,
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
      const localeName = parseRequiredQuery(request.query, 'locale');
      const guards = parseGuards(request.query);
      const db = requireDb(deps.db);
      try {
        const control = await readControl(db);
        enforceControl(control, 'locale');
        const row = await requirePluginRow(db, principal.userId, pluginId);
        checkGuards(row, guards);
        const messages = messagesForLocale(row.locale, localeName);
        return successEnvelope({ messages });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  app.get(
    PLUGIN_RESOURCES_PATH,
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
      const resourcePath = parseResourcePath(request.query);
      const guards = parseGuards(request.query);
      const db = requireDb(deps.db);
      try {
        const control = await readControl(db);
        enforceControl(control, 'resources');
        const row = await requirePluginRow(db, principal.userId, pluginId);
        const resources = resourcesMapOf(row);
        const base64 = resources?.[resourcePath];
        if (base64 === undefined) {
          throw new ApiError(404, 'not_found', 'The plugin resource was not found.', {
            details: { reason: 'resource_not_found' },
          });
        }
        checkGuards(row, guards);
        return successEnvelope({ base64 });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
