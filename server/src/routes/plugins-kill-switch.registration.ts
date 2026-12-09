// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin kill-switch registration adapter (AD-1207; desain E1
// seksi 4.2.2, langkah (g), rank 161). Wires the POST
// /api/admin/plugins/kill-switch route (routes/
// plugins-kill-switch.ts): the admin flip of the runtime kill
// switch, with the plugin_kill_switch_changed audit event.
//
// Rank note: 161 is the next free rank after 160 (events),
// read from routes-generated.ts at implementation time (the
// design leaves this rank to the implementor, seksi 4.2.2).
// The registration generator
// (scripts/generate-registration.mjs) fails on a duplicate
// REGISTRATION_ORDER and requires REGISTRATION_ID to match
// the file stem; this adapter therefore carries its own id
// 'plugins-kill-switch' and rank 161. Regenerate
// routes-generated.ts after adding this adapter.
//
// Deps: a Drizzle handle built from ctx.config.databaseUrl when one
// is configured, closed through the close registry (citations
// adapter pattern). When no DATABASE_URL is configured the route
// stays registered with a null handle and fails closed with 503
// per request, so the route census is stable across boot
// variants. Auth is enforced by the global hook (the route sets
// requiresAuth: true) plus the admin-role check in the handler;
// the route needs no store, no auth context, and no config
// beyond the database handle.

import type { RegistrationContext } from '../registration/context.js';
import { createDb, type Database } from '../db/index.js';
import { registerPluginKillSwitchRoutes } from './plugins-kill-switch.js';

export const REGISTRATION_ID = 'plugins-kill-switch' as const;
export const REGISTRATION_ORDER = 161;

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
  await registerPluginKillSwitchRoutes(ctx.app, { db });
}
