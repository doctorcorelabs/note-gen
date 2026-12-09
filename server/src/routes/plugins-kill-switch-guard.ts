// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Kill-switch preHandler for the E1 plugin mutation routes
// (AD-1207, desain E1 seksi 4.2.3, langkah (g)). One shared
// factory, used by the four mutation routes that must refuse
// while the kill switch is active:
//
// - POST /api/plugins/import
// - POST /api/plugins/{pluginId}/rollback
// - POST /api/plugins/{pluginId}/confirm-activation
// - DELETE /api/plugins/{pluginId}
//
// When plugin_control.kill_switch_active is true the preHandler
// answers 503 plugin_disabled before the handler runs, so no
// plugin row is read and nothing is written. "Without touching
// the database" in the design means exactly that: no plugin
// table is touched and no write happens. The single
// plugin_control row read is the enforcement check itself,
// the same read the handler-level checks of steps (c)-(f)
// already perform as the second layer; the preHandler only
// moves that read earlier, ahead of any plugin data access.
// A missing control row reads as inactive, the migration
// default. PUT /api/plugins/host-state is deliberately NOT
// guarded here: the Jalan A only-disabling test needs the
// stored slice, so that route enforces the switch inside its
// handler (plugins-host-state-write.ts). The two read routes
// stay open while the switch is active, so clients and
// operators can still observe the state.
//
// Ordering: Fastify runs application-level preHandler hooks
// (the frozen auth hook: session, Origin, CSRF) before
// route-level preHandlers, so an unauthenticated or
// CSRF-invalid request still answers 401/403 first; the
// 503 here only reaches an authenticated request.
//
// Fail closed: a null database handle or a control-row read
// failure answers 503 service_unavailable, never allows a
// mutation through.

import { eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import { pluginControl } from '../db/schema/index.js';
import { ApiError } from '../plugins/envelope.js';

export function pluginKillSwitchDisabledError(): ApiError {
  return new ApiError(
    503,
    'plugin_disabled',
    'Plugins are disabled by the kill switch.',
    { retryable: true },
  );
}

/**
 * Build the route preHandler that enforces the kill switch for
 * one mutation route. The database handle is captured from the
 * route deps at registration time.
 */
export function createPluginKillSwitchPreHandler(
  db: Database | null,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (_request: FastifyRequest, _reply: FastifyReply) => {
    if (db === null) {
      throw ApiError.serviceUnavailable('The database is not available.');
    }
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
    if (control?.killSwitchActive === true) {
      throw pluginKillSwitchDisabledError();
    }
  };
}
