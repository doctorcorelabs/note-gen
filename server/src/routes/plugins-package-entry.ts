// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// GET /api/plugins/{pluginId}/entry: the package entry route of
// E2 (desain E2 seksi 1-5, draf AD-1209). It follows the AD-1193
// pattern: route file here, registration adapter in
// plugins-package-entry.registration.ts, rank 162,
// requiresAuth true, standard envelope.
//
// Request: GET /api/plugins/{pluginId}/entry with required query
// expectedVersion and expectedContentHash. The web adapter turns
// the GET arguments of readPluginEntry into this query string, so
// the client call in backend.ts needs no change. Unknown query
// parameters are ignored (kontrak K-09).
//
// Response: 200 { source, version, contentHash } with source the
// active row entry_source byte-identical to the imported source,
// and version and contentHash the active row values. A pending
// activation is never served: the staged package becomes
// executable only after confirm-activation (E1 import semantics).
//
// Order of checks (desain E2 seksi 5.3, binding):
// 0. Global auth hook (session + Origin + CSRF) runs first.
// 1. Kill-switch preHandler (shared guard): 503 plugin_disabled
//    while the switch is active, before the handler runs.
// 2. Parse pluginId and the two query guards: 400
//    validation_failed with details.field on a missing or empty
//    value.
// 3. Second-layer kill-switch check in the handler: 503
//    plugin_disabled, same as the E1 mutation routes.
// 4. Phase gate: 403 plugin_phase_off while phase is 'off'
//    (including a missing control row, which reads as 'off').
//    The gate is checked before the plugin row is read, so the
//    installed state does not leak while the gate is closed.
// 5. Plugin row for this user: 404 not_found when not installed.
// 6. entry_source null (manifest without an entry): 404
//    not_found with details.reason 'entry_not_found'.
// 7. Guard mismatch: 409 revision_conflict with details.reason
//    'version_mismatch' or 'hash_mismatch' plus the expected and
//    current values. A 404 here would lie: the plugin exists,
//    only the caller expectation is stale (kontrak K-03, E1
//    confirm-activation precedent).
//
// Kill switch and phase gate on a GET read are substantive
// decisions (desain E2 seksi 4-5, draf AD-1209): entry returns
// executable code, not observability. The two E1 read routes
// (host-state, installed) stay open while the switch is active
// because they return state and metadata only; entry is treated
// like a mutation for enforcement because serving it is what
// makes activation possible. If the parent rejects draf AD-1209,
// the only change is to drop the preHandler and the handler
// checks here, with no schema or wire change.
//
// Auth: cookie session like every browser route (session + Origin
// + CSRF through the global hook). Every query is filtered by the
// user_id of the principal; a plugin installed by another user
// answers 404, not 403, so its existence does not leak.
//
// No audit event: reading an entry is not a mutation, same as
// the two E1 reads. Fail closed (desain E1 seksi 6): a null
// database handle or a failed read answers 503
// service_unavailable. No E2 route executes anything (AD-14):
// this route only returns text.

import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import { pluginControl, pluginInstalls } from '../db/schema/index.js';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import { createPluginKillSwitchPreHandler } from './plugins-kill-switch-guard.js';

export const PLUGIN_ENTRY_PATH = '/api/plugins/:pluginId/entry';

export interface PluginPackageEntryRouteDeps {
  // Drizzle handle, or null when no DATABASE_URL is configured.
  // Null fails closed with 503 per request, mirroring the
  // host-install routes: the route stays registered so the route
  // census is stable across boot variants.
  db: Database | null;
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
    'Plugin entry is not available while the plugin phase is off.',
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

function parseEntryQuery(query: unknown): {
  expectedVersion: string;
  expectedContentHash: string;
} {
  const record =
    typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {};
  const expectedVersion = record['expectedVersion'];
  if (typeof expectedVersion !== 'string' || expectedVersion === '') {
    throw ApiError.validation('The expectedVersion query is required.', {
      field: 'expectedVersion',
    });
  }
  const expectedContentHash = record['expectedContentHash'];
  if (typeof expectedContentHash !== 'string' || expectedContentHash === '') {
    throw ApiError.validation('The expectedContentHash query is required.', {
      field: 'expectedContentHash',
    });
  }
  return { expectedVersion, expectedContentHash };
}

export async function registerPluginPackageEntryRoutes(
  app: FastifyInstance,
  deps: PluginPackageEntryRouteDeps,
): Promise<void> {
  app.get(
    PLUGIN_ENTRY_PATH,
    {
      config: { requiresAuth: true },
      preHandler: [createPluginKillSwitchPreHandler(deps.db)],
    },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const pluginId = parsePluginId(request.params);
      const guards = parseEntryQuery(request.query);
      const db = requireDb(deps.db);
      try {
        // Control row, read once for both enforcement checks.
        // A missing row reads as phase 'off' with the kill
        // switch inactive, the migration default (desain E1
        // seksi 6). A read failure fails closed with 503
        // service_unavailable.
        let control;
        try {
          [control] = await db
            .select()
            .from(pluginControl)
            .where(eq(pluginControl.id, 1))
            .limit(1);
        } catch {
          throw ApiError.serviceUnavailable('The plugin store is not available.');
        }
        // Second-layer kill-switch check (the preHandler is the
        // first layer): refuse before touching any plugin row.
        if (control?.killSwitchActive === true) {
          throw pluginDisabledError();
        }
        // Phase gate (desain E2 seksi 5): entry is the execution
        // payload, so it follows the mutation rule, not the
        // observation-read rule.
        if ((control?.phase ?? 'off') === 'off') {
          throw pluginPhaseOffError();
        }
        const [row] = await db
          .select()
          .from(pluginInstalls)
          .where(
            and(
              eq(pluginInstalls.userId, principal.userId),
              eq(pluginInstalls.pluginId, pluginId),
            ),
          )
          .limit(1);
        if (row === undefined) {
          throw ApiError.notFound('The plugin is not installed.');
        }
        if (row.entrySource === null) {
          throw new ApiError(404, 'not_found', 'The plugin has no entry source.', {
            details: { reason: 'entry_not_found' },
          });
        }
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
        return successEnvelope({
          source: row.entrySource,
          version: row.version,
          contentHash: row.contentHash,
        });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
