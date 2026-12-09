// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// POST /api/plugins/{pluginId}/rollback,
// POST /api/plugins/{pluginId}/confirm-activation, and
// DELETE /api/plugins/{pluginId}: the three lifecycle routes of
// the plugins-host-install group (AD-1207, desain E1 seksi 5,
// endpoints 5 to 7). They follow the AD-1193 pattern: route file
// here, registration adapter in
// plugins-lifecycle.registration.ts, requiresAuth true, standard
// envelope. The registration rank is 159, not 156: rank 156 is
// taken by plugins-host-install.registration.ts and the
// registration generator forbids a duplicate rank; the logical
// group is still plugins-host-install (see the registration
// adapter header).
//
// Kill switch (desain E1 seksi 4.2.3, layered defense): each
// handler reads plugin_control first; a missing row reads as
// inactive. When kill_switch_active is true the handler answers
// 503 plugin_disabled before touching any plugin data (no
// install row read, no write). The enforcing preHandler landed
// in step (g) and runs before these handlers; this handler check
// is the second layer. When the control row cannot be read at all
// the routes fail closed with 503 service_unavailable (desain E1
// seksi 6).
//
// Pending activation contract, as written by the import step
// (plugins-import.ts, steps (c)+(d)): an update import does NOT
// advance the installed row. The active version, manifest, and
// entry source stay untouched, and the new package is staged in
// pendingActivation as { version, contentHash, manifest,
// entrySource, locale, usage }. A fresh install writes
// previousVersion null and pendingActivation null. The design
// (seksi 2.2) names the pending_activation column but not its
// shape; the staged-package shape above is the contract the
// import step implemented, and these routes read exactly it.
//
// State transitions (one transaction each, mutation plus audit
// together, so a failed audit write fails the mutation):
// - Rollback: with a pending update it discards the pending
//   update (pre-confirm, T9): pending_activation is cleared and
//   the still-active version is returned, previous_package
//   untouched. With no pending update and a previous_package
//   snapshot it restores that snapshot as the active package
//   (post-confirm, AD-1213): the seven snapshot fields move back
//   into the active columns, previous_package is cleared and
//   previous_version nulled, installed_at untouched, host state
//   untouched. With neither pending nor snapshot the answer is
//   409 no_previous_version. A snapshot that is present but fails
//   the shared package-shape parse answers 500 internal_error:
//   corrupt stored data, never a restored broken package. Audit
//   plugin_rollback with direction pre_confirm or post_confirm.
// - Confirm-activation: pending_activation must exist and its
//   version and contentHash must match the body. It moves the
//   current active package whole into previous_package (seven
//   fields) and writes previous_version as its mirror, then
//   promotes the staged package into the installed row (version,
//   contentHash, manifest, entrySource, locale, usage) and
//   clears pending_activation. Audit
//   plugin_activation_confirmed with the additive previousVersion.
// - Uninstall: deletes the plugin_installs row and removes the
//   plugin key from the state map of every plugin_host_state
//   row of the user. Host-state rows themselves stay (their
//   revision is untouched), so other plugins keep their state.
//   Audit plugin_uninstalled. In E1 there is no per-plugin data
//   store yet (storage endpoints are E3), so removedData echoes
//   the effective removeData flag. In E3 (desain E3 seksi 2.8)
//   removeData true also deletes every plugin_storage row for
//   (user, pluginId) in both scopes inside the same transaction,
//   and the audit carries the additive removedStorageKeys count
//   (0 when removeData is false); removeData false keeps the
//   storage rows, so a later reinstall finds its data again.
//
// Post-confirm rollback (AD-1213): previous_version is the
// mirror of previous_package.version, written by confirm and
// nulled when a post-confirm rollback consumes the snapshot.
// The jsonb snapshot is the source of truth, not the text
// mirror. Depth is 1: a post-confirm rollback does not save the
// package it replaces, so a second rollback answers 409 and the
// way back is a fresh import with full validation.
//
// Error codes: 404 not_found for an unknown plugin; 409
// revision_conflict with details.reason for the state conflicts
// (the design names the 409 status only, not a code; the group
// uses revision_conflict for every optimistic guard, and the
// reason keeps the cases apart). The 503 kill-switch code
// plugin_disabled is introduced by AD-1207; its wire-catalog
// entry in envelope.ts landed with the integration step, so
// pluginDisabledError uses the catalog literal directly.
//
// Auth: cookie session like every browser route (session +
// Origin + CSRF through the global hook). Every query is
// filtered by the user_id of the principal; no cross-user
// access. Fail closed: a null database handle or a failed
// read/write answers 503 service_unavailable.

import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AUDIT_EVENT_TYPES } from '../auth/values.js';
import type { Database } from '../db/index.js';
import {
  auditEvents,
  pluginControl,
  pluginHostState,
  pluginInstalls,
  pluginStorage,
  type PluginPackageSnapshot,
} from '../db/schema/index.js';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import { parsePluginPackageSnapshot } from './plugins-import.js';
import { createPluginKillSwitchPreHandler } from './plugins-kill-switch-guard.js';

export const PLUGIN_ROLLBACK_PATH = '/api/plugins/:pluginId/rollback';
export const PLUGIN_CONFIRM_ACTIVATION_PATH = '/api/plugins/:pluginId/confirm-activation';
export const PLUGIN_UNINSTALL_PATH = '/api/plugins/:pluginId';

export interface PluginLifecycleRouteDeps {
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

function pluginDisabledError(): ApiError {
  return new ApiError(
    503,
    'plugin_disabled',
    'Plugins are disabled.',
    { retryable: true },
  );
}

function userAgentOf(request: FastifyRequest): string | null {
  const value = request.headers['user-agent'];
  return typeof value === 'string' ? value : null;
}

async function assertKillSwitchOff(db: Database): Promise<void> {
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
    throw pluginDisabledError();
  }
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A staged pending update, parsed by the one shared
// package-shape validator (plugins-import.ts). A pending value
// that is not a well-formed staged package is not a confirmable
// pending update, so it parses as null. The pending shape never
// stores a source, so the parsed source reads as null here.
function parsePendingActivation(value: unknown): PluginPackageSnapshot | null {
  return parsePluginPackageSnapshot(value);
}

// A stored previous package, parsed by the same validator. The
// caller must check the result itself: a null here on a
// non-null stored value means corrupt stored data, which the
// rollback handler answers with 500, never with a broken
// package. A restorable snapshot always carries a source, so
// the returned shape narrows source to a string.
type RestorablePackageSnapshot = PluginPackageSnapshot & { source: string };

function parsePreviousPackage(value: unknown): RestorablePackageSnapshot | null {
  const parsed = parsePluginPackageSnapshot(value);
  if (parsed === null || parsed.source === null) {
    return null;
  }
  return {
    version: parsed.version,
    contentHash: parsed.contentHash,
    source: parsed.source,
    manifest: parsed.manifest,
    entrySource: parsed.entrySource,
    locale: parsed.locale,
    usage: parsed.usage,
  };
}

function parseConfirmActivationBody(body: unknown): {
  version: string;
  expectedContentHash: string;
} {
  if (!isRecord(body)) {
    throw ApiError.validation('The request body is not valid.', {
      field: 'version',
    });
  }
  const version = body['version'];
  if (typeof version !== 'string' || version === '') {
    throw ApiError.validation('The version field is required.', {
      field: 'version',
    });
  }
  const expectedContentHash = body['expectedContentHash'];
  if (typeof expectedContentHash !== 'string' || expectedContentHash === '') {
    throw ApiError.validation('The expectedContentHash field is required.', {
      field: 'expectedContentHash',
    });
  }
  return { version, expectedContentHash };
}

function parseUninstallBody(body: unknown): { removeData: boolean } {
  if (body === undefined || body === null) {
    return { removeData: false };
  }
  if (!isRecord(body)) {
    throw ApiError.validation('The request body is not valid.', {
      field: 'removeData',
    });
  }
  const removeData = body['removeData'];
  if (removeData === undefined) {
    return { removeData: false };
  }
  if (typeof removeData !== 'boolean') {
    throw ApiError.validation('The removeData field must be a boolean.', {
      field: 'removeData',
    });
  }
  return { removeData };
}

export async function registerPluginLifecycleRoutes(
  app: FastifyInstance,
  deps: PluginLifecycleRouteDeps,
): Promise<void> {
  const killSwitchPreHandler = createPluginKillSwitchPreHandler(deps.db);
  app.post(
    PLUGIN_ROLLBACK_PATH,
    { config: { requiresAuth: true }, preHandler: [killSwitchPreHandler] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const pluginId = parsePluginId(request.params);
      const db = requireDb(deps.db);
      await assertKillSwitchOff(db);
      try {
        const restored = await db.transaction(async (tx) => {
          // Row lock (R9, desain seksi 3.4): a concurrent
          // rollback or confirm on the same plugin waits here
          // and then reads the post-commit row, so the second
          // post-confirm rollback sees previous_package null
          // and answers 409 no_previous_version.
          const [row] = await tx
            .select()
            .from(pluginInstalls)
            .where(
              and(
                eq(pluginInstalls.userId, principal.userId),
                eq(pluginInstalls.pluginId, pluginId),
              ),
            )
            .limit(1)
            .for('update');
          if (row === undefined) {
            throw ApiError.notFound('The plugin is not installed.');
          }
          const pending = parsePendingActivation(row.pendingActivation);
          if (pending !== null) {
            // Pre-confirm rollback (T9): discard the pending
            // update, leave previous_package untouched, and answer
            // the still-active identity. The audit records the
            // direction plus the unchanged from/to identity.
            await tx
              .update(pluginInstalls)
              .set({ pendingActivation: null })
              .where(eq(pluginInstalls.id, row.id));
            await tx.insert(auditEvents).values({
              userId: principal.userId,
              actorUserId: principal.userId,
              eventType: AUDIT_EVENT_TYPES.pluginRollback,
              ip: request.ip ?? null,
              userAgent: userAgentOf(request),
              metadata: {
                pluginId,
                direction: 'pre_confirm',
                fromVersion: row.version,
                toVersion: row.version,
                fromContentHash: row.contentHash,
                toContentHash: row.contentHash,
              },
            });
            return {
              pluginId,
              version: row.version,
              contentHash: row.contentHash,
            };
          }
          if (row.previousPackage === null) {
            throw ApiError.revisionConflict(
              { reason: 'no_previous_version' },
              { status: 409 },
              'The plugin has no previous version to roll back to.',
            );
          }
          const previous = parsePreviousPackage(row.previousPackage);
          if (previous === null) {
            // Corrupt stored data, never a restored broken
            // package (AD-1213 seksi 3.5).
            throw ApiError.internalError('The stored previous package is not valid.');
          }
          // Post-confirm rollback (AD-1213): restore the whole
          // snapshot as the active package and consume it, so a
          // second rollback answers 409. installed_at is not
          // set, so it keeps the first install time; updated_at
          // moves through the schema on-update hook. Host state
          // is not touched: rollback restores a package, not
          // enablement.
          await tx
            .update(pluginInstalls)
            .set({
              version: previous.version,
              contentHash: previous.contentHash,
              source: previous.source,
              manifest: previous.manifest,
              entrySource: previous.entrySource,
              locale: previous.locale,
              usage: previous.usage,
              previousPackage: null,
              previousVersion: null,
            })
            .where(eq(pluginInstalls.id, row.id));
          await tx.insert(auditEvents).values({
            userId: principal.userId,
            actorUserId: principal.userId,
            eventType: AUDIT_EVENT_TYPES.pluginRollback,
            ip: request.ip ?? null,
            userAgent: userAgentOf(request),
            metadata: {
              pluginId,
              direction: 'post_confirm',
              fromVersion: row.version,
              toVersion: previous.version,
              fromContentHash: row.contentHash,
              toContentHash: previous.contentHash,
            },
          });
          return {
            pluginId,
            version: previous.version,
            contentHash: previous.contentHash,
          };
        });
        return successEnvelope(restored);
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  app.post(
    PLUGIN_CONFIRM_ACTIVATION_PATH,
    { config: { requiresAuth: true }, preHandler: [killSwitchPreHandler] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const pluginId = parsePluginId(request.params);
      const db = requireDb(deps.db);
      await assertKillSwitchOff(db);
      const body = parseConfirmActivationBody(request.body);
      try {
        const confirmed = await db.transaction(async (tx) => {
          // Row lock (R9, desain seksi 3.4): the same lock as
          // the rollback read, so a confirm racing a rollback
          // on the same plugin serializes behind it and reads
          // the post-commit row (409 when its precondition is
          // gone), instead of both acting on one pre-state.
          const [row] = await tx
            .select()
            .from(pluginInstalls)
            .where(
              and(
                eq(pluginInstalls.userId, principal.userId),
                eq(pluginInstalls.pluginId, pluginId),
              ),
            )
            .limit(1)
            .for('update');
          if (row === undefined) {
            throw ApiError.notFound('The plugin is not installed.');
          }
          const pending = parsePendingActivation(row.pendingActivation);
          if (pending === null) {
            throw ApiError.revisionConflict(
              { reason: 'no_pending_activation' },
              { status: 409 },
              'The plugin has no pending activation to confirm.',
            );
          }
          if (
            pending.version !== body.version ||
            pending.contentHash !== body.expectedContentHash
          ) {
            throw ApiError.revisionConflict(
              { reason: 'hash_mismatch' },
              { status: 409 },
              'The pending activation does not match the requested version and content hash.',
            );
          }
          // Move the current active package whole into
          // previous_package before promoting the staged one
          // (AD-1213): all seven fields, so a post-confirm
          // rollback can restore it. previous_version mirrors
          // the snapshot version.
          const previousPackage: PluginPackageSnapshot = {
            version: row.version,
            contentHash: row.contentHash,
            source: row.source,
            manifest: row.manifest,
            entrySource: row.entrySource,
            locale: row.locale,
            usage: row.usage,
          };
          await tx
            .update(pluginInstalls)
            .set({
              version: pending.version,
              contentHash: pending.contentHash,
              manifest: pending.manifest,
              entrySource: pending.entrySource,
              locale: pending.locale,
              usage: pending.usage,
              previousPackage,
              previousVersion: row.version,
              pendingActivation: null,
            })
            .where(eq(pluginInstalls.id, row.id));
          await tx.insert(auditEvents).values({
            userId: principal.userId,
            actorUserId: principal.userId,
            eventType: AUDIT_EVENT_TYPES.pluginActivationConfirmed,
            ip: request.ip ?? null,
            userAgent: userAgentOf(request),
            metadata: { pluginId, version: pending.version, previousVersion: row.version },
          });
          return {
            pluginId,
            version: pending.version,
            contentHash: pending.contentHash,
          };
        });
        return successEnvelope(confirmed);
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  app.delete(
    PLUGIN_UNINSTALL_PATH,
    { config: { requiresAuth: true }, preHandler: [killSwitchPreHandler] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const pluginId = parsePluginId(request.params);
      const db = requireDb(deps.db);
      await assertKillSwitchOff(db);
      const body = parseUninstallBody(request.body);
      try {
        const removed = await db.transaction(async (tx) => {
          // Row lock (T7, desain E3 seksi 5.2): the same lock
          // pattern as the rollback and confirm reads (R9), so
          // an uninstall racing a rollback or confirm on the
          // same plugin serializes against it: whichever locks
          // first wins, the other reads the post-commit row.
          const [row] = await tx
            .select()
            .from(pluginInstalls)
            .where(
              and(
                eq(pluginInstalls.userId, principal.userId),
                eq(pluginInstalls.pluginId, pluginId),
              ),
            )
            .limit(1)
            .for('update');
          if (row === undefined) {
            throw ApiError.notFound('The plugin is not installed.');
          }
          await tx.delete(pluginInstalls).where(eq(pluginInstalls.id, row.id));
          // E3 seksi 2.8: removeData true deletes every storage
          // row for (user, pluginId) in both scopes (no scope
          // filter); false keeps them. The count is the audit
          // metadata below.
          let removedStorageKeys = 0;
          if (body.removeData) {
            const deleted = await tx
              .delete(pluginStorage)
              .where(
                and(
                  eq(pluginStorage.userId, principal.userId),
                  eq(pluginStorage.pluginId, pluginId),
                ),
              )
              .returning({ id: pluginStorage.id });
            removedStorageKeys = deleted.length;
          }
          const hostRows = await tx
            .select()
            .from(pluginHostState)
            .where(eq(pluginHostState.userId, principal.userId));
          for (const hostRow of hostRows) {
            if (!(pluginId in hostRow.state)) {
              continue;
            }
            const nextState = { ...hostRow.state };
            delete nextState[pluginId];
            await tx
              .update(pluginHostState)
              .set({ state: nextState })
              .where(
                and(
                  eq(pluginHostState.userId, principal.userId),
                  eq(pluginHostState.workspaceId, hostRow.workspaceId),
                ),
              );
          }
          await tx.insert(auditEvents).values({
            userId: principal.userId,
            actorUserId: principal.userId,
            eventType: AUDIT_EVENT_TYPES.pluginUninstalled,
            ip: request.ip ?? null,
            userAgent: userAgentOf(request),
            metadata: { pluginId, removedData: body.removeData, removedStorageKeys },
          });
          return { pluginId, removedData: body.removeData };
        });
        return successEnvelope(removed);
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
