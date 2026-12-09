// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin workspace attachments registration adapter (E3,
// desain E3 seksi 3.6 and 3.7, rank 166). Wires the GET/POST
// /api/plugins/workspace/attachments routes and the GET
// /api/plugins/workspace/notes/preview-chunk route
// (routes/plugins-workspace-attachments.ts): attachment read and
// create with the 1 MiB cap, and byte-range preview reads with
// the attachments.read permission (desain E3 seksi 3.6 and 3.7,
// draf AD-1217).
//
// Rank note: 166 is the next free rank after 165
// (plugins-workspace-notes), read from routes-generated.ts at
// implementation time. The registration generator
// (scripts/generate-registration.mjs) fails on a duplicate
// REGISTRATION_ORDER and requires REGISTRATION_ID to match the
// file stem; this adapter therefore carries its own id
// 'plugins-workspace-attachments' and rank 166. Regenerate
// routes-generated.ts after adding this adapter (S3 owns the
// regeneration and the wiring that follows it).
//
// Deps: a Drizzle handle built from ctx.config.databaseUrl when
// one is configured, closed through the close registry
// (citations adapter pattern), plus the session-to-workspace
// identity resolver built from the same handle
// (workspace-read adapter pattern) and the parent workspace
// root from ctx.config.workspaceRoot (AD-1112 D1/D2). When no
// DATABASE_URL is configured the routes stay registered with a
// null handle and fail closed with 503 per request, so the route
// census is stable across boot variants. Auth is enforced by
// the global hook (the routes set requiresAuth: true); the
// routes need no store, no auth context, and no config beyond
// the database handle, the resolver, the parent root, and
// the auth context (D-4 meter buckets).

import type { RegistrationContext } from '../registration/context.js';
import { createDb, type Database } from '../db/index.js';
import { createPluginMeter } from '../middleware/plugin-meter.js';
import { createDrizzleWorkspaceIdentityResolver } from '../services/workspace/reconcile-index-pg.js';
import type { WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';
import { registerPluginWorkspaceAttachmentsRoutes } from './plugins-workspace-attachments.js';

export const REGISTRATION_ID = 'plugins-workspace-attachments' as const;
export const REGISTRATION_ORDER = 166;

export async function registerGroup(ctx: RegistrationContext): Promise<void> {
  const databaseUrl = ctx.config.databaseUrl;
  let db: Database | null = null;
  let resolveIdentity: WorkspaceIdentityResolver | undefined;
  if (databaseUrl !== undefined && databaseUrl.trim() !== '') {
    const handle = createDb(databaseUrl);
    ctx.close.append(async () => {
      await handle.close();
    });
    db = handle.db;
    resolveIdentity = createDrizzleWorkspaceIdentityResolver(handle.db);
  }
  await registerPluginWorkspaceAttachmentsRoutes(ctx.app, {
    db,
    resolveIdentity,
    workspaceRoot: ctx.config.workspaceRoot,
    meter: createPluginMeter({ auth: ctx.auth, resolveIdentity }),
  });
}
