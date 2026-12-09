// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin package registration adapter (E3, desain E3 seksi 3.4,
// rank 164). Wires the GET /api/plugins/{pluginId}/locale and
// GET /api/plugins/{pluginId}/resources routes
// (routes/plugins-package.ts): locale messages and resource
// base64 from the active row, with expectedVersion and
// expectedContentHash guards, 409 revision_conflict on a guard
// mismatch, 503 plugin_disabled while the kill switch is active,
// and 403 plugin_phase_off while the phase is below p2 (desain
// E3 seksi 3.4 and 8, draf AD-1217). Usage is not registered:
// the plugin_read_usage command stays a declaration without a
// handler (desain E3 seksi 3.4).
//
// Rank note: 164 is the next free rank after 163
// (plugins-storage), read from routes-generated.ts at
// implementation time. The registration generator
// (scripts/generate-registration.mjs) fails on a duplicate
// REGISTRATION_ORDER and requires REGISTRATION_ID to match the
// file stem; this adapter therefore carries its own id
// 'plugins-package' and rank 164. Regenerate
// routes-generated.ts after adding this adapter (S3 owns the
// regeneration and the wiring that follows it).
//
// Deps: a Drizzle handle built from ctx.config.databaseUrl when one
// is configured, closed through the close registry (citations
// adapter pattern), plus the session-to-workspace identity
// resolver built from the same handle for the D-4 meter workspace
// key, and the auth context for the meter buckets. When no
// DATABASE_URL is configured the routes stay registered with a
// null handle and fail closed with 503 per request, so the route
// census is stable across boot variants. Auth is enforced by the
// global hook (the routes set requiresAuth: true); the routes
// need no store, no auth context, and no config beyond the
// database handle, the resolver, and the auth context.

import type { RegistrationContext } from '../registration/context.js';
import { createDb, type Database } from '../db/index.js';
import { createPluginMeter } from '../middleware/plugin-meter.js';
import { createDrizzleWorkspaceIdentityResolver } from '../services/workspace/reconcile-index-pg.js';
import type { WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';
import { registerPluginPackageRoutes } from './plugins-package.js';

export const REGISTRATION_ID = 'plugins-package' as const;
export const REGISTRATION_ORDER = 164;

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
  await registerPluginPackageRoutes(ctx.app, {
    db,
    meter: createPluginMeter({ auth: ctx.auth, resolveIdentity }),
  });
}
