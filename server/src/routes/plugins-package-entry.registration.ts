// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin package entry registration adapter (E2, desain E2 seksi
// 7, rank 162). Wires the GET /api/plugins/{pluginId}/entry
// route (routes/plugins-package-entry.ts): the read of the active
// entry source with expectedVersion and expectedContentHash
// guards, 409 revision_conflict on a guard mismatch, 503
// plugin_disabled while the kill switch is active, and 403
// plugin_phase_off while the phase is off (desain E2 seksi 2-5,
// draf AD-1209).
//
// Rank note: 162 is the next free rank after 161
// (plugins-kill-switch), read from routes-generated.ts at
// implementation time. The registration generator
// (scripts/generate-registration.mjs) fails on a duplicate
// REGISTRATION_ORDER and requires REGISTRATION_ID to match the
// file stem; this adapter therefore carries its own id
// 'plugins-package-entry' and rank 162. Regenerate
// routes-generated.ts after adding this adapter.
//
// Deps: a Drizzle handle built from ctx.config.databaseUrl when one
// is configured, closed through the close registry (citations
// adapter pattern). When no DATABASE_URL is configured the route
// stays registered with a null handle and fails closed with 503
// per request, so the route census is stable across boot
// variants. Auth is enforced by the global hook (the route sets
// requiresAuth: true); the route needs no store, no auth context,
// and no config beyond the database handle.

import type { RegistrationContext } from '../registration/context.js';
import { createDb, type Database } from '../db/index.js';
import { registerPluginPackageEntryRoutes } from './plugins-package-entry.js';

export const REGISTRATION_ID = 'plugins-package-entry' as const;
export const REGISTRATION_ORDER = 162;

export async function registerGroup(ctx: RegistrationContext): Promise<void> {
  const databaseUrl = ctx.config.databaseUrl;
  let db: Database | null = null;
  if (databaseUrl !== undefined && databaseUrl.trim() !== '') {
    const handle = createDb(databaseUrl);
    ctx.close.append(async () => {
      await handle.close();
    });
    db = handle.db;
  }
  await registerPluginPackageEntryRoutes(ctx.app, { db });
}
