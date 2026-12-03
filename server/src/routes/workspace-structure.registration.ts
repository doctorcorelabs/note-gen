// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Workspace structure registration adapter (AD-61; desain
// registrasi programatik section 3.3, rank 60). Wires the three
// V3-05 structure registrars that had no production caller before
// W4-WIRE (HARNESS-5): mkdir, move, and trash.
//
// Routes declared by this group (kontrak 3.1):
// - POST /api/workspace/mkdir (routes/workspace-mkdir.ts)
// - POST /api/workspace/move (routes/workspace-move.ts)
// - POST /api/workspace/move/repair-links (routes/workspace-move.ts)
// - DELETE /api/workspace/file (routes/workspace-trash.ts)
// - DELETE /api/workspace/folder (routes/workspace-trash.ts)
// - GET /api/workspace/trash (routes/workspace-trash.ts)
// - POST /api/workspace/trash (routes/workspace-trash.ts)
// - POST /api/workspace/trash/:id/restore (routes/workspace-trash.ts)
// - DELETE /api/workspace/trash/:id (routes/workspace-trash.ts)
// - DELETE /api/workspace/trash (routes/workspace-trash.ts)
//
// Deps: the parent workspace root comes from config (AD-1112
// D1). The trash root comes from config.trashRoot when set
// (TRASH_ROOT, the parent trash root per AD-1112 D3); when unset,
// the trash registrar derives its sibling default from the
// resolved parent root (desain-workspace-api.md section 5.1).
// Fase 2, S-P0-13 (AD-1112 D2): the session-to-workspace identity
// resolver is wired from a dedicated Drizzle handle when
// DATABASE_URL is configured (the records/reconcile pattern), and
// its close step is appended to the shared close registry. When no
// URL is configured the resolver stays absent and every mkdir,
// move, and trash route answers 503 (fail-closed). S-P0-14 wires
// the trash routes with the same shared resolver
// (createDrizzleWorkspaceIdentityResolver, reconcile-index-pg.ts),
// not a second handle. Move idempotency is NOT wired here: no
// idempotency store is passed, so Idempotency-Key headers on move
// requests are accepted and ignored, exactly as the registrar
// behaves with that dep omitted. Wiring a durable move idempotency
// store is a follow-up; the in-memory store used by the move spec
// is test-only and must never be wired into production.

import type { RegistrationContext } from '../registration/context.js';
import { createDb } from '../db/index.js';
import { registerWorkspaceMkdirRoutes } from './workspace-mkdir.js';
import { registerWorkspaceMoveRoutes } from './workspace-move.js';
import { registerWorkspaceTrashRoutes } from './workspace-trash.js';
import { createDrizzleWorkspaceIdentityResolver } from '../services/workspace/reconcile-index-pg.js';
import type { WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';

export const REGISTRATION_ID = 'workspace-structure' as const;
export const REGISTRATION_ORDER = 60;

export async function registerGroup(ctx: RegistrationContext): Promise<void> {
  const databaseUrl = ctx.config.databaseUrl;
  let resolveIdentity: WorkspaceIdentityResolver | undefined;
  if (databaseUrl !== undefined && databaseUrl.trim() !== '') {
    const handle = createDb(databaseUrl);
    ctx.close.append(async () => {
      await handle.close();
    });
    resolveIdentity = createDrizzleWorkspaceIdentityResolver(handle.db);
  }
  await registerWorkspaceMkdirRoutes(ctx.app, {
    workspaceRoot: ctx.config.workspaceRoot,
    ...(resolveIdentity !== undefined ? { resolveIdentity } : {}),
  });
  await registerWorkspaceMoveRoutes(ctx.app, {
    workspaceRoot: ctx.config.workspaceRoot,
    ...(resolveIdentity !== undefined ? { resolveIdentity } : {}),
  });
  await registerWorkspaceTrashRoutes(ctx.app, {
    workspaceRoot: ctx.config.workspaceRoot,
    ...(ctx.config.trashRoot !== undefined ? { trashRoot: ctx.config.trashRoot } : {}),
    ...(resolveIdentity !== undefined ? { resolveIdentity } : {}),
  });
}
