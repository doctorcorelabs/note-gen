// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// GET /api/plugins/host-state and GET /api/plugins/installed:
// the two read routes of the plugins-host-install group (AD-1207,
// desain E1 seksi 5, endpoints 1 and 3). Both follow the AD-1193
// pattern: route file here, registration adapter in
// plugins-host-install.registration.ts, one group rank 156,
// requiresAuth true, standard envelope.
//
// GET /api/plugins/host-state (command plugin_read_host_state):
// query workspaceId is required (desain E1 seksi 2.6 butir i): a
// missing, empty, or over-128-character value answers 400
// validation_failed with details.field 'workspaceId'. The response
// is 200 { revision, state, killSwitchActive, phase } with state
// the per-workspace slice for the requested workspace only, never
// the full client V1 document. When no row exists yet the answer
// is revision 0 and state {} (an empty map).
//
// GET /api/plugins/installed (command plugin_list_installed):
// 200 { plugins: [{ pluginId, version, contentHash, source,
// manifest, installedAt, pendingActivation, previousVersion }] }.
// entry_source is never returned here (desain E1 seksi 5 butir
// 4): the entry source is read only through the package
// endpoint (E2/E3). previous_package is likewise never
// returned; only its version mirror previousVersion (string or
// null, AD-1213) is exposed, so clients can tell whether a
// post-confirm rollback is available.
//
// Auth: cookie session like every browser route (session + Origin
// + CSRF through the global hook). Every query is filtered by the
// user_id of the principal; host-state is also filtered by the
// workspace_id from the query. No cross-user access.
//
// Fail closed (desain E1 seksi 6): when the database is not
// configured or a read fails, the routes answer 503
// service_unavailable instead of allowing anything. A missing
// plugin_control row is not a database failure: it reads as phase
// 'off' with the kill switch inactive, the migration default. The
// single id 1 control row is created by the admin kill-switch
// step (upsert); these read routes never write it.

import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import { pluginControl, pluginHostState, pluginInstalls } from '../db/schema/index.js';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';

export const PLUGIN_HOST_STATE_PATH = '/api/plugins/host-state';
export const PLUGIN_INSTALLED_PATH = '/api/plugins/installed';

// Maximum workspaceId length (desain E1 seksi 2.6 butir i).
export const PLUGIN_WORKSPACE_ID_MAX_LENGTH = 128;

export interface PluginHostInstallRouteDeps {
  // Drizzle handle, or null when no DATABASE_URL is configured.
  // Null fails closed with 503 per request, mirroring the
  // citations adapter: the routes stay registered so the route
  // census is stable across boot variants.
  db: Database | null;
}

function requireDb(db: Database | null): Database {
  if (db === null) {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  return db;
}

function parseWorkspaceId(query: unknown): string {
  const workspaceId =
    typeof query === 'object' && query !== null
      ? (query as Record<string, unknown>)['workspaceId']
      : undefined;
  if (
    typeof workspaceId !== 'string' ||
    workspaceId.length === 0 ||
    workspaceId.trim().length === 0 ||
    workspaceId.length > PLUGIN_WORKSPACE_ID_MAX_LENGTH
  ) {
    throw ApiError.validation('The workspaceId query is required.', {
      field: 'workspaceId',
    });
  }
  return workspaceId;
}

export async function registerPluginHostInstallRoutes(
  app: FastifyInstance,
  deps: PluginHostInstallRouteDeps,
): Promise<void> {
  app.get(
    PLUGIN_HOST_STATE_PATH,
    { config: { requiresAuth: true } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const workspaceId = parseWorkspaceId(request.query);
      const db = requireDb(deps.db);
      try {
        const [row] = await db
          .select()
          .from(pluginHostState)
          .where(
            and(
              eq(pluginHostState.userId, principal.userId),
              eq(pluginHostState.workspaceId, workspaceId),
            ),
          )
          .limit(1);
        const [control] = await db
          .select()
          .from(pluginControl)
          .where(eq(pluginControl.id, 1))
          .limit(1);
        return successEnvelope({
          revision: row?.revision ?? 0,
          state: row?.state ?? {},
          killSwitchActive: control?.killSwitchActive ?? false,
          phase: control?.phase ?? 'off',
        });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  app.get(
    PLUGIN_INSTALLED_PATH,
    { config: { requiresAuth: true } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const db = requireDb(deps.db);
      try {
        const rows = await db
          .select()
          .from(pluginInstalls)
          .where(eq(pluginInstalls.userId, principal.userId))
          .orderBy(asc(pluginInstalls.installedAt), asc(pluginInstalls.pluginId));
        return successEnvelope({
          plugins: rows.map((row) => ({
            pluginId: row.pluginId,
            version: row.version,
            contentHash: row.contentHash,
            source: row.source,
            manifest: row.manifest,
            // Times are timestamptz in the database and epoch
            // milliseconds in the API (schema convention).
            installedAt: row.installedAt.getTime(),
            pendingActivation: row.pendingActivation ?? null,
            previousVersion: row.previousVersion ?? null,
          })),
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
