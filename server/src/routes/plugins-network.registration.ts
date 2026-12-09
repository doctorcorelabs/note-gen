// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin network proxy registration adapter (E4, desain E4 seksi
// 2.2, rank 167). Wires the POST /api/plugins/network/fetch
// route (routes/plugins-network.ts): the SSRF-guarded proxy
// for plugin network.fetch on phase p3, 503 plugin_disabled
// while the kill switch is active, 403 plugin_phase_off while
// the phase is below p3, and the AD-1192 D-4 proxy ceilings
// (60/min per plugin, 240/min per workspace, probing 10/min,
// egress 20/80 MiB/min) through the plugin_proxy:* helpers.
//
// Rank note: 167 is the next free rank after 166
// (plugins-workspace-attachments), read from
// routes-generated.ts at implementation time. The registration
// generator (scripts/generate-registration.mjs) fails on a
// duplicate REGISTRATION_ORDER and requires REGISTRATION_ID to
// match the file stem; this adapter therefore carries its own
// id 'plugins-network' and rank 167. Regenerate
// routes-generated.ts after adding this adapter (S3 owns the
// regeneration and the wiring that follows it).
//
// Deps: a Drizzle handle built from ctx.config.databaseUrl when
// one is configured, closed through the close registry
// (citations adapter pattern), plus the session-to-workspace
// identity resolver built from the same handle
// (workspace-read adapter pattern) for the meter workspace
// key, plus ctx.auth for the proxy rate-limit store and
// secret. When no DATABASE_URL is configured the route stays
// registered with a null handle and fails closed with 503 per
// request, so the route census is stable across boot variants.
// Auth is enforced by the global hook (the route sets
// requiresAuth: true); the route needs no store, no auth
// context, and no config beyond the database handle, the
// resolver, and the auth context. The production upstream
// dispatcher is the pinned HTTPS dispatcher (no second DNS
// lookup); the route default supplies it.

import type { RegistrationContext } from '../registration/context.js';
import { createDb, type Database } from '../db/index.js';
import { createDrizzleWorkspaceIdentityResolver } from '../services/workspace/reconcile-index-pg.js';
import type { WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';
import { registerPluginNetworkRoutes } from './plugins-network.js';

export const REGISTRATION_ID = 'plugins-network' as const;
export const REGISTRATION_ORDER = 167;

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
  await registerPluginNetworkRoutes(ctx.app, {
    db,
    resolveIdentity,
    auth: ctx.auth,
  });
}
