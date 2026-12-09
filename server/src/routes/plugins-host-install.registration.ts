// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin host and installation registration adapter (AD-1207;
// desain registrasi programatik section 3.3, rank 156). Wires the
// two read routes of the plugins-host-install group (routes/
// plugins-host-install.ts): GET /api/plugins/host-state and GET
// /api/plugins/installed.
//
// Deps: a Drizzle handle built from ctx.config.databaseUrl when one
// is configured, closed through the close registry (citations
// adapter pattern). When no DATABASE_URL is configured the routes
// stay registered with a null handle and fail closed with 503 per
// request, so the route census is stable across boot variants.
// Auth is enforced by the global hook (both routes set
// requiresAuth: true); the routes need no store, no auth context,
// and no config beyond the database handle.

import type { RegistrationContext } from '../registration/context.js';
import { createDb, type Database } from '../db/index.js';
import { registerPluginHostInstallRoutes } from './plugins-host-install.js';

export const REGISTRATION_ID = 'plugins-host-install' as const;
export const REGISTRATION_ORDER = 156;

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
  await registerPluginHostInstallRoutes(ctx.app, { db });
}
