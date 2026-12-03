// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Workspace trash routes (owner V3-05, part 3; AD-57 overlap).
// Kontrak 3.1, trash side, all seven routes:
//
//   DELETE /api/workspace/file              move one file to trash
//   DELETE /api/workspace/folder            move one folder to trash
//   POST   /api/workspace/trash             batch move to trash
//   GET    /api/workspace/trash             list trash entries
//   POST   /api/workspace/trash/{id}/restore restore one entry
//   DELETE /api/workspace/trash/{id}        purge one entry
//   DELETE /api/workspace/trash             empty all trash
//
// All seven share the one trash engine in
// services/workspace/trash.ts, so there is exactly one trash
// implementation. This is workspace FILE trash, not marks trash:
// DELETE /api/marks/trash belongs to the records worker (AD-32).
//
// Isolation (S-P0-14, AD-1112 D2/D3/D5, desain-isolasi
// 4.2): every handler resolves the caller's identity from the
// session principal through the wired identity resolver before
// touching the trash, and passes it to the engine, which only
// ever operates inside the caller's per-workspace trash
// directory. No resolver wired answers 503 (the capability is
// absent, the reconcile precedent); a null identity answers the
// generic 404 (AD-08: a missing workspace and a denied workspace
// are indistinguishable). Entries owned by someone else answer
// the same generic 404 on restore and purge, and never appear in
// list or purgeAll.
//
// Authentication comes from the frozen global auth hook
// (middleware/auth-hook.ts): these routes set requiresAuth true and
// rely on the hook for the 401 session check plus the Origin and
// CSRF checks on mutations. Each handler also re-checks the
// principal with requirePrincipal (DA-05-12), so a route mounted
// on a bare Fastify app without the hook still fails closed 401
// instead of running anonymously. GET needs the session only. JSON
// responses use the canonical envelope (plugins/envelope.ts).
// Unknown JSON body fields are rejected (kontrak K-09); unknown
// query parameters are ignored (kontrak 1.5).
//
// Registration is the integrator's job (AD-57): this module only
// exports registerWorkspaceTrashRoutes, following the workspace-read
// pattern. No AppDeps field is added: the workspace root comes from
// config at registration time, like the read routes.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { getPrincipal } from '../middleware/auth-hook.js';
import { requirePrincipal } from './settings.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import {
  fieldError,
  rejectUnknownFields,
  requireJsonObject,
} from '../services/workspace/write-guards.js';
import {
  createWorkspaceTrash,
  type WorkspaceTrashDeps,
} from '../services/workspace/trash.js';
import type { WorkspaceIdentity, WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';

export interface WorkspaceTrashRouteDeps extends WorkspaceTrashDeps {
  // Fase 2, S-P0-13/S-P0-14 (AD-1112 D2): the session-to-workspace
  // identity resolver, wired by the registration adapter from the
  // Drizzle handle when a database URL is configured. Absent means
  // every trash route answers 503 (fail-closed: no trash operation
  // may fall back to the parent root or the shared trash directory);
  // a resolver that returns null answers the generic 404 (AD-08).
  resolveIdentity?: WorkspaceIdentityResolver;
}

// Body cap for the trash routes that carry a body (kontrak 6.2,
// "64 KiB workspace"; DA-05-08): the same 64 KiB the mkdir, move,
// and reconcile routes enforce, so a large batch body is rejected
// by Fastify before the item-count limit is even reached.
export const TRASH_BODY_LIMIT_BYTES = 64 * 1024;

function queryRecord(request: FastifyRequest): Record<string, unknown> {
  const query = request.query as unknown;
  if (typeof query === 'object' && query !== null) {
    return query as Record<string, unknown>;
  }
  return {};
}

function actorIdOf(request: FastifyRequest): string | undefined {
  return getPrincipal(request)?.userId;
}

// DELETE file/folder (desain 2.8): there is no one-step permanent
// delete from the workspace. A request with permanent=true answers
// 400 invalid_query; purge happens only through the trash
// endpoints. The check runs before path validation, so the
// rejection is deterministic. Any other permanent value (for
// example permanent=false) is not a permanent-delete request and
// is ignored like any other unknown query value (kontrak 1.5).
function rejectPermanentDelete(query: Record<string, unknown>): void {
  const permanent = query['permanent'];
  const requested =
    permanent === 'true' ||
    (Array.isArray(permanent) && permanent.includes('true'));
  if (requested) {
    throw new ApiError(400, 'invalid_query', 'The query string is not valid.');
  }
}

export async function registerWorkspaceTrashRoutes(
  app: FastifyInstance,
  deps: WorkspaceTrashRouteDeps,
): Promise<void> {
  // The resolver stays at the route layer: the engine receives
  // the resolved identity per call and never resolves it itself.
  const { resolveIdentity, ...trashDeps } = deps;
  const trash = createWorkspaceTrash({
    ...trashDeps,
    // DA-6 F4: surface per-item move failures in the server log.
    onWarn: deps.onWarn ?? ((message, details) => {
      app.log.warn(details, message);
    }),
  });

  // Resolve the caller's trash identity for one request (S-P0-14).
  // Authorization runs before any validation or disk access.
  async function requireTrashIdentity(request: FastifyRequest): Promise<WorkspaceIdentity> {
    const principal = getPrincipal(request);
    if (principal === undefined || resolveIdentity === undefined) {
      throw ApiError.serviceUnavailable();
    }
    const identity = await resolveIdentity(principal);
    if (identity === null) {
      throw ApiError.notFound();
    }
    return identity;
  }
  // DA-6 F4: warn at boot when the trash root is not writable
  // instead of failing the first delete (UTANG-UJI-10 lesson).
  void trash.probeTrashRoot().then((writable) => {
    if (!writable) {
      app.log.warn('workspace trash root is not writable; deletes to trash will fail');
    }
  });

  // DELETE /api/workspace/file?path=<relatif>: move one file to
  // trash. A folder at the path answers 409 wrong_kind; a repeat
  // after the move answers 404 not_found.
  app.delete(
    '/api/workspace/file',
    { config: { requiresAuth: true } },
    async (request: FastifyRequest) => {
      // DA-05-12: re-check the principal the hook attached.
      const { userId } = requirePrincipal(request);
      const identity = await requireTrashIdentity(request);
      const query = queryRecord(request);
      rejectPermanentDelete(query);
      const result = await trash.moveToTrash(query['path'], {
        identity,
        expectedKind: 'file',
        actorId: userId,
      });
      return successEnvelope(result);
    },
  );

  // DELETE /api/workspace/folder?path=<relatif>: move one folder
  // subtree to trash as a single entry. A file at the path
  // answers 409 wrong_kind.
  app.delete(
    '/api/workspace/folder',
    { config: { requiresAuth: true } },
    async (request: FastifyRequest) => {
      // DA-05-12: re-check the principal the hook attached.
      const { userId } = requirePrincipal(request);
      const identity = await requireTrashIdentity(request);
      const query = queryRecord(request);
      rejectPermanentDelete(query);
      const result = await trash.moveToTrash(query['path'], {
        identity,
        expectedKind: 'folder',
        actorId: userId,
      });
      return successEnvelope(result);
    },
  );

  // GET /api/workspace/trash: paginated list, deletedAt descending.
  app.get(
    '/api/workspace/trash',
    { config: { requiresAuth: true } },
    async (request: FastifyRequest) => {
      // DA-05-12: re-check the principal the hook attached.
      requirePrincipal(request);
      const identity = await requireTrashIdentity(request);
      const query = queryRecord(request);
      const result = await trash.list(
        { cursor: query['cursor'], limit: query['limit'] },
        identity,
      );
      return successEnvelope(result);
    },
  );

  // POST /api/workspace/trash: batch move to trash, per-item
  // results. Body { paths[] }, 1 to maxBatchPaths paths; an empty
  // array or an over-limit array answers 400 validation_failed.
  app.post(
    '/api/workspace/trash',
    { config: { requiresAuth: true }, bodyLimit: TRASH_BODY_LIMIT_BYTES },
    async (request: FastifyRequest) => {
      // DA-05-12: re-check the principal the hook attached.
      requirePrincipal(request);
      const identity = await requireTrashIdentity(request);
      const body = requireJsonObject(request.body);
      rejectUnknownFields(body, ['paths']);
      const paths = body['paths'];
      if (!Array.isArray(paths)) {
        throw fieldError('paths', 'expected an array');
      }
      if (paths.length < 1 || paths.length > trash.maxBatchPaths) {
        throw fieldError('paths', `expected 1 to ${trash.maxBatchPaths} paths`);
      }
      const result = await trash.moveBatch(paths, {
        actorId: actorIdOf(request),
        identity,
      });
      return successEnvelope(result);
    },
  );

  // POST /api/workspace/trash/{id}/restore: restore to the original
  // path, or to body.target. Never overwrites an occupied target.
  app.post(
    '/api/workspace/trash/:id/restore',
    { config: { requiresAuth: true }, bodyLimit: TRASH_BODY_LIMIT_BYTES },
    async (request: FastifyRequest) => {
      // DA-05-12: re-check the principal the hook attached.
      requirePrincipal(request);
      const identity = await requireTrashIdentity(request);
      const params = request.params as { id?: unknown };
      const body = request.body === undefined ? {} : requireJsonObject(request.body);
      rejectUnknownFields(body, ['target']);
      const target = body['target'];
      if (target !== undefined && typeof target !== 'string') {
        throw fieldError('target', 'expected a string');
      }
      const result = await trash.restore(params.id, {
        target: typeof target === 'string' ? target : undefined,
        actorId: actorIdOf(request),
        identity,
      });
      return successEnvelope(result);
    },
  );

  // DELETE /api/workspace/trash/{id}: purge one entry permanently.
  app.delete(
    '/api/workspace/trash/:id',
    { config: { requiresAuth: true } },
    async (request: FastifyRequest) => {
      // DA-05-12: re-check the principal the hook attached.
      requirePrincipal(request);
      const identity = await requireTrashIdentity(request);
      const params = request.params as { id?: unknown };
      const result = await trash.purge(params.id, identity);
      return successEnvelope(result);
    },
  );

  // DELETE /api/workspace/trash: empty all trash. Body JSON
  // { confirm: true } is mandatory; anything else answers 400
  // confirm_required.
  app.delete(
    '/api/workspace/trash',
    { config: { requiresAuth: true }, bodyLimit: TRASH_BODY_LIMIT_BYTES },
    async (request: FastifyRequest) => {
      // DA-05-12: re-check the principal the hook attached.
      requirePrincipal(request);
      const identity = await requireTrashIdentity(request);
      if (request.body === undefined) {
        throw new ApiError(400, 'confirm_required', 'Confirmation is required to empty the trash.');
      }
      const body = requireJsonObject(request.body);
      rejectUnknownFields(body, ['confirm']);
      if (body['confirm'] !== true) {
        throw new ApiError(400, 'confirm_required', 'Confirmation is required to empty the trash.');
      }
      const result = await trash.purgeAll(identity);
      return successEnvelope(result);
    },
  );
}
