// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin storage registration adapter (E3, desain E3 seksi 2.6,
// rank 163). Wires the GET/PUT/DELETE
// /api/plugins/{pluginId}/storage/{key} routes
// (routes/plugins-storage.ts): per-key storage with the broker
// composite key parsed and canonicalized server-side, 1 MiB per
// value, 5 MiB total per plugin, at most 1000 keys per plugin,
// 503 plugin_disabled while the kill switch is active, and 403
// plugin_phase_off while the phase is below p2 (desain E3 seksi
// 2, draf AD-1217).
//
// Rank note: 163 is the next free rank after 162
// (plugins-package-entry), read from routes-generated.ts at
// implementation time. The registration generator
// (scripts/generate-registration.mjs) fails on a duplicate
// REGISTRATION_ORDER and requires REGISTRATION_ID to match the
// file stem; this adapter therefore carries its own id
// 'plugins-storage' and rank 163. Regenerate
// routes-generated.ts after adding this adapter (S3 owns the
// regeneration and the wiring that follows it).
//
// Deps: a Drizzle handle built from ctx.config.databaseUrl when
// one is configured, closed through the close registry
// (citations adapter pattern), plus the session-to-workspace
// identity resolver built from the same handle
// (workspace-read adapter pattern): workspace-scope keys need
// the session identity UUID, device-scope keys never touch it.
// When no DATABASE_URL is configured the routes stay registered
// with a null handle and fail closed with 503 per request, so
// the route census is stable across boot variants. Auth is
// enforced by the global hook (the routes set requiresAuth:
// true); the routes need no store, no auth context, and no
// config beyond the database handle, the resolver, and the
// auth context (D-4 meter buckets).

import type { RegistrationContext } from '../registration/context.js';
import { createDb, type Database } from '../db/index.js';
import { createPluginMeter } from '../middleware/plugin-meter.js';
import { createDrizzleWorkspaceIdentityResolver } from '../services/workspace/reconcile-index-pg.js';
import type { WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';
import { registerPluginStorageRoutes } from './plugins-storage.js';

export const REGISTRATION_ID = 'plugins-storage' as const;
export const REGISTRATION_ORDER = 163;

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
  await registerPluginStorageRoutes(ctx.app, {
    db,
    resolveIdentity,
    meter: createPluginMeter({ auth: ctx.auth, resolveIdentity }),
  });
}
