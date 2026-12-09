// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// PUT /api/plugins/host-state: the write route of the
// plugins-host-install group (AD-1207, desain E1 seksi 5
// endpoint 2, seksi 3). This is the only enable/disable path:
// the client commits its full PersistedPluginsStateV1 document
// as nextState, and the server stores only the per-workspace
// slice for the workspaceId query (desain E1 seksi 2.6).
//
// Wire (desain E1 seksi 2.6 butir i-ii, seksi 3.2):
// - Query workspaceId is required: missing, empty, or over 128
//   characters answers 400 validation_failed with
//   details.field 'workspaceId'.
// - Body is exactly { expectedRevision, nextState } (400
//   validation_failed with details.field on any other shape).
//   nextState is the full client V1 document: schemaVersion must
//   be 1, revision a safe integer >= 0, and every plugin entry in
//   every workspace of nextState.workspaces must be installed
//   for this user (400 otherwise). Only the slice for the
//   requested workspace is written; other workspaces in the
//   document are validated but never stored.
// - Optimistic concurrency is per (user, workspace) row:
//   expectedRevision must equal the stored revision (0 when no
//   row exists yet). On match the slice is written, the revision
//   rises by 1, and the answer is 200 { revision, state } with
//   state the per-workspace slice. On mismatch the answer is 409
//   revision_conflict with details.expectedRevision and
//   details.currentRevision. No automatic merge.
// - Phase gate (desain E1 seksi 3.2.4): when
//   plugin_control.phase is 'off', any change of enablement
//   from 'disabled' (or absent) to 'enabled' ('workspace' or
//   'all-workspaces') answers 403 plugin_phase_off. Disabling is
//   always allowed, in any phase. A missing plugin_control row
//   reads as phase 'off' with the kill switch inactive, the
//   migration default.
// - Kill switch, Jalan A (desain E1 seksi 3.2.4 butir 4 and
//   seksi 4.2.3): when the kill switch is active, the handler
//   first tests the precise "only disabling" definition,
//   conditions (a)-(e), by comparing the stored slice and the
//   nextState slice for the target workspace (packageRevision is
//   not part of the definition: it is a local client counter the
//   server never stores). When the PUT passes, it continues with
//   the normal rules (validation, 409, phase gate for the
//   enabling direction, which a disable-only PUT never trips).
//   When it fails, the answer is 503 plugin_disabled and nothing
//   is written. This check lives in the handler, not in a
//   preHandler, because a preHandler cannot decide
//   "only disabling" without reading the stored slice.
// - Audit (desain E1 seksi 3.2.5): on every successful PUT the
//   server diffs enablement per plugin in the target workspace
//   and writes one audit event per plugin that changed
//   (plugin_enabled or plugin_disabled), in the same transaction
//   as the write.
//
// Error codes plugin_phase_off and plugin_disabled live in the
// API_ERROR_CODES catalog (envelope.ts); the error constructors
// below use the catalog literals directly.
//
// Auth: cookie session like every browser route (session + Origin
// + CSRF through the global hook). Every query is filtered by the
// user_id of the principal; no cross-user access. Fail closed:
// when the database is not configured the route answers 503
// service_unavailable.

import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import { auditEvents, pluginControl, pluginHostState, pluginInstalls } from '../db/schema/index.js';
import { AUDIT_EVENT_TYPES } from '../auth/values.js';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import { PLUGIN_WORKSPACE_ID_MAX_LENGTH } from './plugins-host-install.js';

export const PLUGIN_HOST_STATE_WRITE_PATH = '/api/plugins/host-state';

const ENABLEMENTS = new Set(['disabled', 'workspace', 'all-workspaces']);

export interface PluginHostStateWriteRouteDeps {
  // Drizzle handle, or null when no DATABASE_URL is configured.
  // Null fails closed with 503 per request, mirroring the read
  // routes: the route stays registered so the route census is
  // stable across boot variants.
  db: Database | null;
}

type WorkspaceSlice = Record<string, Record<string, unknown>>;
type HostStateDocument = Record<string, unknown>;

function requireDb(db: Database | null): Database {
  if (db === null) {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  return db;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bodyValidationError(field: string): never {
  throw ApiError.validation('Request validation failed.', { field });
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

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function enablementOf(entry: Record<string, unknown>): string {
  const enablement = entry['enablement'];
  return typeof enablement === 'string' ? enablement : '';
}

/**
 * Parse the PUT body into its exact shape. Throws
 * ApiError.validation with details.field naming the rejected
 * field. This is the structural parse only: the installed-plugin
 * membership check runs later, against the database.
 */
function parseCommitBody(body: unknown): { expectedRevision: number; nextState: HostStateDocument } {
  if (!isRecord(body)) {
    bodyValidationError('body');
  }
  for (const key of Object.keys(body)) {
    if (key !== 'expectedRevision' && key !== 'nextState') {
      bodyValidationError(key);
    }
  }
  const expectedRevision = body['expectedRevision'];
  if (!isSafeNonNegativeInteger(expectedRevision)) {
    bodyValidationError('expectedRevision');
  }
  const nextState = body['nextState'];
  if (!isRecord(nextState)) {
    bodyValidationError('nextState');
  }
  if (nextState['schemaVersion'] !== 1) {
    bodyValidationError('nextState.schemaVersion');
  }
  if (!isSafeNonNegativeInteger(nextState['revision'])) {
    bodyValidationError('nextState.revision');
  }
  const workspaces = nextState['workspaces'];
  if (!isRecord(workspaces)) {
    bodyValidationError('nextState.workspaces');
  }
  for (const [workspaceId, slice] of Object.entries(workspaces)) {
    if (!isRecord(slice)) {
      bodyValidationError(`nextState.workspaces.${workspaceId}`);
    }
    for (const [pluginId, entry] of Object.entries(slice)) {
      const field = `nextState.workspaces.${workspaceId}.${pluginId}`;
      if (!isRecord(entry)) {
        bodyValidationError(field);
      }
      if (!ENABLEMENTS.has(enablementOf(entry))) {
        bodyValidationError(`${field}.enablement`);
      }
      if (entry['permissions'] !== undefined && !isRecord(entry['permissions'])) {
        bodyValidationError(`${field}.permissions`);
      }
      if (entry['settings'] !== undefined && !isRecord(entry['settings'])) {
        bodyValidationError(`${field}.settings`);
      }
      if (entry['enabledFingerprint'] !== undefined && typeof entry['enabledFingerprint'] !== 'string') {
        bodyValidationError(`${field}.enabledFingerprint`);
      }
    }
  }
  return { expectedRevision, nextState };
}

/** The per-workspace slices of a V1 document, as parsed records. */
function workspacesOf(nextState: HostStateDocument): Record<string, WorkspaceSlice> {
  return nextState['workspaces'] as Record<string, WorkspaceSlice>;
}

/** Order-insensitive deep equality for JSON-shaped values. */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }
    return leftKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]),
    );
  }
  return false;
}

/** A workspace entry without its enablement, for condition (c). */
function entryWithoutEnablement(entry: Record<string, unknown>): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key !== 'enablement') {
      rest[key] = value;
    }
  }
  return rest;
}

/**
 * The precise "only disabling" test (desain E1 seksi 3.2.4 butir
 * 4), comparing the stored slices with the nextState slices.
 * storedByWorkspace holds the stored slice per workspace id
 * (missing workspace means an empty slice). Conditions:
 * (a) a plugin new to the target workspace may only enter with
 * enablement 'disabled'; (b) the enablement of a plugin already
 * present is unchanged or moves to 'disabled'; (c) no other
 * field of PluginWorkspaceState changes (permissions, settings,
 * enabledFingerprint stay identical); (d) a plugin entry may be
 * deleted only when its stored enablement is already 'disabled';
 * (e) any change at all to another workspace in the same
 * nextState disqualifies the PUT. packageRevision is not part
 * of this definition: it is a local client counter the server
 * never stores.
 */
function isOnlyDisabling(
  storedByWorkspace: Map<string, WorkspaceSlice>,
  nextState: HostStateDocument,
  targetWorkspaceId: string,
): boolean {
  const workspaces = workspacesOf(nextState);
  const storedTarget = storedByWorkspace.get(targetWorkspaceId) ?? {};
  const nextTarget = workspaces[targetWorkspaceId] ?? {};
  for (const [pluginId, nextEntry] of Object.entries(nextTarget)) {
    const storedEntry = storedTarget[pluginId];
    if (storedEntry === undefined) {
      // Condition (a): a new plugin may only enter disabled.
      if (enablementOf(nextEntry) !== 'disabled') {
        return false;
      }
      continue;
    }
    // Condition (b): enablement unchanged or to 'disabled'.
    const storedEnablement = enablementOf(storedEntry);
    const nextEnablement = enablementOf(nextEntry);
    if (nextEnablement !== storedEnablement && nextEnablement !== 'disabled') {
      return false;
    }
    // Condition (c): no other field of the entry changes.
    if (!deepEqual(entryWithoutEnablement(storedEntry), entryWithoutEnablement(nextEntry))) {
      return false;
    }
  }
  for (const [pluginId, storedEntry] of Object.entries(storedTarget)) {
    // Condition (d): deletion only when already disabled.
    if (nextTarget[pluginId] === undefined && enablementOf(storedEntry) !== 'disabled') {
      return false;
    }
  }
  for (const [workspaceId, nextSlice] of Object.entries(workspaces)) {
    if (workspaceId === targetWorkspaceId) {
      continue;
    }
    // Condition (e): any change to another workspace disqualifies.
    const storedSlice = storedByWorkspace.get(workspaceId) ?? {};
    if (!deepEqual(storedSlice, nextSlice)) {
      return false;
    }
  }
  return true;
}

function pluginPhaseOffError(): ApiError {
  return new ApiError(
    403,
    'plugin_phase_off',
    'Plugin activation is not available while the plugin phase is off.',
  );
}

/**
 * Postgres unique-violation detection for the first-PUT race
 * (F2). Drizzle wraps the pg error in DrizzleQueryError (message
 * "Failed query: ..."); the pg code 23505 lives on .cause, not on
 * the wrapper. A bare pg error carries .code directly; check both
 * shapes, as in knowledge-upsert-source.ts.
 */
function isUniqueViolation(error: unknown): boolean {
  const candidates: unknown[] = [error];
  if (typeof error === 'object' && error !== null && 'cause' in error) {
    candidates.push((error as { cause?: unknown }).cause);
  }
  return candidates.some(
    (candidate) =>
      typeof candidate === 'object' &&
      candidate !== null &&
      'code' in candidate &&
      (candidate as { code?: unknown }).code === '23505',
  );
}

function pluginDisabledError(): ApiError {
  return new ApiError(
    503,
    'plugin_disabled',
    'Plugins are disabled by the kill switch.',
    { retryable: true },
  );
}

export async function registerPluginHostStateWriteRoutes(
  app: FastifyInstance,
  deps: PluginHostStateWriteRouteDeps,
): Promise<void> {
  app.put(
    PLUGIN_HOST_STATE_WRITE_PATH,
    { config: { requiresAuth: true } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const workspaceId = parseWorkspaceId(request.query);
      // Structural parse first: the kill-switch test below needs a
      // parsed document to compare against the stored slice, and a
      // malformed body answers 400 either way.
      const { expectedRevision, nextState } = parseCommitBody(request.body);
      const db = requireDb(deps.db);
      try {
        return await db.transaction(async (tx) => {
          const [control] = await tx
            .select()
            .from(pluginControl)
            .where(eq(pluginControl.id, 1))
            .limit(1);
          // A missing control row reads as phase 'off' with the
          // kill switch inactive, the migration default (same as
          // the read routes).
          const phase = control?.phase ?? 'off';
          const killSwitchActive = control?.killSwitchActive ?? false;

          // Lock every host-state row of this user: the decision
          // (kill switch, phase gate, revision) and the write must
          // see one consistent snapshot, and condition (e) of the
          // only-disabling test compares other workspaces too.
          const storedRows = await tx
            .select()
            .from(pluginHostState)
            .where(eq(pluginHostState.userId, principal.userId))
            .for('update');
          const storedByWorkspace = new Map<string, WorkspaceSlice>();
          for (const row of storedRows) {
            storedByWorkspace.set(row.workspaceId, row.state as WorkspaceSlice);
          }
          const storedTarget = storedByWorkspace.get(workspaceId) ?? {};
          const currentRevision =
            storedRows.find((row) => row.workspaceId === workspaceId)?.revision ?? 0;

          // Kill switch, Jalan A: test "only disabling" first.
          // A PUT that only disables continues with the normal
          // rules below; any other PUT answers 503 and writes
          // nothing.
          if (killSwitchActive && !isOnlyDisabling(storedByWorkspace, nextState, workspaceId)) {
            throw pluginDisabledError();
          }

          // Installed-plugin membership (desain E1 seksi 3.2.3):
          // every plugin entry in every workspace of the document
          // must be installed for this user.
          const workspaces = workspacesOf(nextState);
          const mentioned = new Set<string>();
          for (const slice of Object.values(workspaces)) {
            for (const pluginId of Object.keys(slice)) {
              mentioned.add(pluginId);
            }
          }
          if (mentioned.size > 0) {
            const installedRows = await tx
              .select({ pluginId: pluginInstalls.pluginId })
              .from(pluginInstalls)
              .where(eq(pluginInstalls.userId, principal.userId));
            const installed = new Set(installedRows.map((row) => row.pluginId));
            for (const [wsId, slice] of Object.entries(workspaces)) {
              for (const pluginId of Object.keys(slice)) {
                if (!installed.has(pluginId)) {
                  throw ApiError.validation('Request validation failed.', {
                    field: `nextState.workspaces.${wsId}.${pluginId}`,
                  });
                }
              }
            }
          }

          const nextTarget: WorkspaceSlice = workspaces[workspaceId] ?? {};

          // Phase gate: enabling (from 'disabled' or absent to
          // 'workspace' or 'all-workspaces') while phase is 'off'
          // is refused. Disabling never trips this gate.
          if (phase === 'off') {
            for (const [pluginId, nextEntry] of Object.entries(nextTarget)) {
              // An absent stored entry counts as 'disabled': a new
              // plugin entering enabled trips the gate too.
              const storedEntry = storedTarget[pluginId];
              const storedEnablement =
                storedEntry === undefined ? 'disabled' : enablementOf(storedEntry);
              const nextEnablement = enablementOf(nextEntry);
              if (
                storedEnablement === 'disabled' &&
                (nextEnablement === 'workspace' || nextEnablement === 'all-workspaces')
              ) {
                throw pluginPhaseOffError();
              }
            }
          }

          // Optimistic concurrency per (user, workspace) row.
          if (expectedRevision !== currentRevision) {
            throw ApiError.revisionConflict(
              { expectedRevision, currentRevision },
              { status: 409 },
            );
          }
          const newRevision = currentRevision + 1;

          // Write the slice for the target workspace only. Other
          // workspaces in the document are validated above but
          // never stored.
          if (storedRows.find((row) => row.workspaceId === workspaceId) === undefined) {
            await tx.insert(pluginHostState).values({
              userId: principal.userId,
              workspaceId,
              revision: newRevision,
              state: nextTarget,
            });
          } else {
            await tx
              .update(pluginHostState)
              .set({ revision: newRevision, state: nextTarget })
              .where(
                and(
                  eq(pluginHostState.userId, principal.userId),
                  eq(pluginHostState.workspaceId, workspaceId),
                ),
              );
          }

          // Audit diff: one event per plugin whose enablement
          // changed in the target workspace, in the same
          // transaction as the write. A removed entry counts as
          // a move to 'disabled'; a new entry counts as a move
          // from 'disabled'.
          const changedPluginIds = new Set([
            ...Object.keys(storedTarget),
            ...Object.keys(nextTarget),
          ]);
          for (const pluginId of changedPluginIds) {
            const oldEnablement = enablementOf(storedTarget[pluginId] ?? {});
            const nextEnablement = enablementOf(nextTarget[pluginId] ?? {});
            const oldEnabled = oldEnablement === 'workspace' || oldEnablement === 'all-workspaces';
            const nextEnabled = nextEnablement === 'workspace' || nextEnablement === 'all-workspaces';
            if (oldEnabled === nextEnabled) {
              continue;
            }
            await tx.insert(auditEvents).values({
              userId: principal.userId,
              actorUserId: principal.userId,
              eventType: nextEnabled
                ? AUDIT_EVENT_TYPES.pluginEnabled
                : AUDIT_EVENT_TYPES.pluginDisabled,
              ip: null,
              userAgent: null,
              metadata: {
                pluginId,
                workspaceId,
                previousEnablement: oldEnablement === '' ? 'disabled' : oldEnablement,
                newEnablement: nextEnablement === '' ? 'disabled' : nextEnablement,
              },
            });
          }

          return successEnvelope({ revision: newRevision, state: nextTarget });
        });
      } catch (error) {
        // F2: the first PUT on a new workspace races on the
        // INSERT below (no row exists to lock, so two PUTs with
        // the same expectedRevision 0 both pass the revision
        // check). The loser hits the (user, workspace) primary
        // key, the only unique-constrained insert in this
        // transaction, and used to fall through to 503
        // service_unavailable. A failed statement aborts the
        // transaction, so the fresh currentRevision is read
        // after rollback, outside it; the winner wrote revision
        // 1, which is the fallback when the re-read finds
        // nothing or itself fails.
        if (isUniqueViolation(error)) {
          let currentRevision = 1;
          try {
            const [conflictRow] = await db
              .select()
              .from(pluginHostState)
              .where(
                and(
                  eq(pluginHostState.userId, principal.userId),
                  eq(pluginHostState.workspaceId, workspaceId),
                ),
              )
              .limit(1);
            if (conflictRow !== undefined) {
              currentRevision = conflictRow.revision;
            }
          } catch {
            // Best-effort re-read: the 409 below still carries
            // the correct revision for the expectedRevision 0
            // race (the winner wrote revision 1).
          }
          throw ApiError.revisionConflict(
            { expectedRevision, currentRevision },
            { status: 409 },
          );
        }
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
