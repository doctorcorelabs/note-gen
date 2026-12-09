// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// POST /api/admin/plugins/kill-switch: the admin kill-switch
// endpoint (AD-1207, desain E1 seksi 4.2.2, langkah (g)).
// Registration adapter in
// plugins-kill-switch.registration.ts, rank 161: the next free
// rank after 160 (events), read from routes-generated.ts at
// implementation time, not guessed.
//
// Contract:
// - Body is exactly { active: boolean }. Any other shape answers
//   400 validation_failed with details.field naming the rejected
//   field.
// - Auth: admin role, following the auth-admin.ts pattern. The
//   frozen global hook enforces the session (401), then Origin,
//   then CSRF (403) for this mutation; the handler only enforces
//   the admin role. A non-admin answers 403 forbidden with the
//   session intact, before any store access.
// - Effect: upserts the single plugin_control row (id 1) with
//   kill_switch_active = active and updated_by = the admin. The
//   row may not exist yet: the read routes treat a missing row
//   as phase 'off' with the switch inactive, and this endpoint
//   creates it on the first flip. The phase column is never
//   touched here; the phase gate is a separate concern and its
//   migration default stays 'off'.
// - Answers 200 { active, updatedAt } with updatedAt as epoch
//   milliseconds (the API timestamp convention).
// - Audit (desain E1 seksi 6): one plugin_kill_switch_changed
//   event in the same transaction as the flip, with
//   actorUserId = updatedBy = the admin and metadata
//   { active, updatedBy }. A repeat of the current value still
//   answers 200 and still writes the event: a flip is an
//   operator action worth auditing even when the value does
//   not change.
//
// Fail closed: a null database handle or a failed write
// answers 503 service_unavailable. No credential column is
// involved; no secret is ever logged or returned.

import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import { auditEvents, pluginControl } from '../db/schema/index.js';
import { AUDIT_EVENT_TYPES } from '../auth/values.js';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import { noStore } from './response-headers.js';

export const PLUGIN_KILL_SWITCH_PATH = '/api/admin/plugins/kill-switch';

export interface PluginKillSwitchRouteDeps {
  // Drizzle handle, or null when no DATABASE_URL is configured.
  // Null fails closed with 503 per request, mirroring the
  // plugin routes: the route stays registered so the route
  // census is stable across boot variants.
  db: Database | null;
}

function requireDb(db: Database | null): Database {
  if (db === null) {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  return db;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseKillSwitchBody(body: unknown): { active: boolean } {
  if (!isRecord(body)) {
    throw ApiError.validation('Request validation failed.', { field: 'body' });
  }
  for (const key of Object.keys(body)) {
    if (key !== 'active') {
      throw ApiError.validation('Request validation failed.', { field: key });
    }
  }
  if (typeof body['active'] !== 'boolean') {
    throw ApiError.validation('Request validation failed.', { field: 'active' });
  }
  return { active: body['active'] };
}

function userAgentOf(request: FastifyRequest): string | null {
  const value = request.headers['user-agent'];
  return typeof value === 'string' ? value : null;
}

export async function registerPluginKillSwitchRoutes(
  app: FastifyInstance,
  deps: PluginKillSwitchRouteDeps,
): Promise<void> {
  app.post(
    PLUGIN_KILL_SWITCH_PATH,
    { config: { requiresAuth: true } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      noStore(reply);
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      // Admin role only (auth-admin.ts pattern): a non-admin
      // answers 403 before any store access.
      if (principal.role !== 'admin') {
        throw ApiError.forbidden();
      }
      const { active } = parseKillSwitchBody(request.body);
      const db = requireDb(deps.db);
      try {
        const updatedAt = await db.transaction(async (tx) => {
          const [existing] = await tx
            .select()
            .from(pluginControl)
            .where(eq(pluginControl.id, 1))
            .limit(1)
            .for('update');
          let rowUpdatedAt: Date;
          if (existing === undefined) {
            // First flip creates the row. Phase stays the
            // migration default 'off'; only the switch moves.
            const [inserted] = await tx
              .insert(pluginControl)
              .values({
                id: 1,
                phase: 'off',
                killSwitchActive: active,
                updatedBy: principal.userId,
              })
              .returning({ updatedAt: pluginControl.updatedAt });
            if (inserted === undefined) {
              throw ApiError.serviceUnavailable('The plugin store is not available.');
            }
            rowUpdatedAt = inserted.updatedAt;
          } else {
            const [updated] = await tx
              .update(pluginControl)
              .set({ killSwitchActive: active, updatedBy: principal.userId })
              .where(eq(pluginControl.id, 1))
              .returning({ updatedAt: pluginControl.updatedAt });
            if (updated === undefined) {
              throw ApiError.serviceUnavailable('The plugin store is not available.');
            }
            rowUpdatedAt = updated.updatedAt;
          }
          // Audit in the same transaction as the flip, so a
          // failed audit write fails the flip instead of
          // leaving an unaudited switch change behind.
          await tx.insert(auditEvents).values({
            userId: principal.userId,
            actorUserId: principal.userId,
            eventType: AUDIT_EVENT_TYPES.pluginKillSwitchChanged,
            ip: request.ip ?? null,
            userAgent: userAgentOf(request),
            metadata: { active, updatedBy: principal.userId },
          });
          return rowUpdatedAt;
        });
        return successEnvelope({ active, updatedAt: updatedAt.getTime() });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
