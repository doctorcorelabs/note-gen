// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin host-state write registration adapter (AD-1207; desain
// registrasi programatik section 3.3, rank 157). Wires the PUT
// /api/plugins/host-state route (routes/
// plugins-host-state-write.ts): the optimistic-concurrency commit
// of the per-workspace host-state slice, the only enable/disable
// path (desain E1 seksi 3, seksi 5 endpoint 2).
//
// Same logical group as the read routes
// (plugins-host-install.registration.ts, rank 156) but its own
// rank 157, so the registration generator sees no duplicate
// REGISTRATION_ORDER; this adapter is a separate file so the
// (c)+(d) step owns it without touching the read routes. The
// routes-generated.ts regeneration (the integration step after
// this step and the (e)+(f) step) wires this adapter in.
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
import { registerPluginHostStateWriteRoutes } from './plugins-host-state-write.js';

export const REGISTRATION_ID = 'plugins-host-state-write' as const;
export const REGISTRATION_ORDER = 157;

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
  await registerPluginHostStateWriteRoutes(ctx.app, { db });
}
