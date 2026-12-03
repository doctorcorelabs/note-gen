// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Registration adapter for the workspace-read group (AD-61, hybrid
// registration). This file only moves the app.ts route block for
// this group into the adapter form; it changes no handler behavior.
//
// Routes declared by the registrar (kontrak 3.1, read side only):
//   GET  /api/workspace/list
//   GET  /api/workspace/file   (raw text, ETag revision)
//   HEAD /api/workspace/file   (same headers, no body, no 415/422)
//   GET  /api/workspace/scan
//   GET  /api/workspace/stat
// Write, move, trash, media, and reconcile routes belong to other
// groups and are deliberately absent here.
//
// Deps: the parent workspace root comes from config (AD-1112
// D1). Fase 2, S-P0-13 (AD-1112 D2): the session-to-workspace
// identity resolver is wired from a dedicated Drizzle handle when
// DATABASE_URL is configured (the records/reconcile pattern), and
// its close step is appended to the shared close registry. When no
// URL is configured the resolver stays absent and every read
// answers 503 (fail-closed). The per-request reader takes the
// workspace UUID as its revision key. Rank 40 keeps this group
// after auth (20) and before workspace-write (50), as in the frozen
// order (AD-40).

import type { RegistrationContext } from '../registration/context.js';
import { createDb } from '../db/index.js';
import { registerWorkspaceReadRoutes } from './workspace-read.js';
import { createDrizzleWorkspaceIdentityResolver } from '../services/workspace/reconcile-index-pg.js';

export const REGISTRATION_ID = 'workspace-read' as const;
export const REGISTRATION_ORDER = 40;

export async function registerGroup(ctx: RegistrationContext): Promise<void> {
  const databaseUrl = ctx.config.databaseUrl;
  if (databaseUrl !== undefined && databaseUrl.trim() !== '') {
    const handle = createDb(databaseUrl);
    ctx.close.append(async () => {
      await handle.close();
    });
    await registerWorkspaceReadRoutes(ctx.app, {
      workspaceRoot: ctx.config.workspaceRoot,
      resolveIdentity: createDrizzleWorkspaceIdentityResolver(handle.db),
    });
  } else {
    await registerWorkspaceReadRoutes(ctx.app, {
      workspaceRoot: ctx.config.workspaceRoot,
    });
  }
}
