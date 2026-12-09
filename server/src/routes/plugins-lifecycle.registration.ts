// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin lifecycle registration adapter (AD-1207; desain E1
// seksi 5 endpoints 5 to 7, rank 159). Wires the three lifecycle
// routes of the plugins-host-install group (routes/
// plugins-lifecycle.ts): POST /api/plugins/{pluginId}/rollback,
// POST /api/plugins/{pluginId}/confirm-activation, and DELETE
// /api/plugins/{pluginId}.
//
// Rank note: the logical group is plugins-host-install rank 156
// (desain E1 seksi 5), but rank 156 is already taken by
// plugins-host-install.registration.ts (steps (a)+(b)), and the
// registration generator (scripts/generate-registration.mjs)
// fails on a duplicate REGISTRATION_ORDER and requires
// REGISTRATION_ID to match the file stem. This adapter therefore
// carries its own id 'plugins-lifecycle' and the next free rank
// after the (c)+(d) adapters, 159 (157 is
// plugins-host-state-write, 158 is plugins-import); the
// integration step regenerates routes-generated.ts and must
// confirm the order.
//
// Deps: a Drizzle handle built from ctx.config.databaseUrl when one
// is configured, closed through the close registry (citations
// adapter pattern). When no DATABASE_URL is configured the routes
// stay registered with a null handle and fail closed with 503 per
// request, so the route census is stable across boot variants.
// Auth is enforced by the global hook (all three routes set
// requiresAuth: true); the routes need no store, no auth context,
// and no config beyond the database handle.

import type { RegistrationContext } from '../registration/context.js';
import { createDb, type Database } from '../db/index.js';
import { registerPluginLifecycleRoutes } from './plugins-lifecycle.js';

export const REGISTRATION_ID = 'plugins-lifecycle' as const;
export const REGISTRATION_ORDER = 159;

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
  await registerPluginLifecycleRoutes(ctx.app, { db });
}
