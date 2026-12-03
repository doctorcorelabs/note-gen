// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Registration adapter for the workspace-write group (AD-61, hybrid
// registration). This file only moves the app.ts route block for
// this group into the adapter form; it changes no handler behavior.
//
// Routes declared by the registrar (kontrak 3.1, write side only):
//   PUT  /api/workspace/file
//   POST /api/workspace/file/append
//   POST /api/workspace/file/patch
//   POST /api/workspace/media
//   PUT  /api/workspace/media
//
// Deps: the V3-04a path/revision modules are wired through the
// write-adapter ports; the index, event, and idempotency ports stay
// unwired until their workers land, so writes succeed with null
// versions and no key replay, exactly as the port contract
// documents. Fase 2, S-P0-13 (AD-1112 D2): the session-to-workspace
// identity resolver is wired from a dedicated Drizzle handle when
// DATABASE_URL is configured (the records/reconcile pattern), and
// its close step is appended to the shared close registry. When no
// URL is configured the resolver stays absent and every write
// answers 503 (fail-closed: no write may fall back to the parent
// root). The parent workspace root (AD-1112 D1) is passed through
// so the service derives the per-workspace directory per request.
//
// G8-D1 / FIX-06 (AD-71) - how the no-Content-Type cap is carried:
// the cap lives inside the registrar, not in app.ts and not in
// this adapter. registerWorkspaceWriteRoutes calls
// registerBufferParsers with the default limits (2 MiB text,
// 20 MiB media) because this adapter passes no textLimitBytes or
// mediaLimitBytes override, exactly as the app.ts block does
// today. The catch-all '*' parser then turns a missing
// Content-Type on a write route into a Buffer body capped by
// writeRouteCap (text cap for PUT file and POST append/patch,
// media cap for PUT/POST media), while a present-but-unknown
// Content-Type still answers 415 and a missing Content-Type
// outside the write routes still answers 415. This adapter must
// never add limit overrides or its own parser: calling the
// registrar unchanged, with the same deps shape, is what keeps
// the FIX-06 behavior. Rank 50 also preserves parser
// registration order before stubs (140); see desain seksi 4.3.

import type { RegistrationContext } from '../registration/context.js';
import { createDb } from '../db/index.js';
import { registerWorkspaceWriteRoutes } from './workspace-write.js';
import { createV304aWritePorts } from '../services/workspace/write-adapter.js';
import { createDrizzleWorkspaceIdentityResolver } from '../services/workspace/reconcile-index-pg.js';

export const REGISTRATION_ID = 'workspace-write' as const;
export const REGISTRATION_ORDER = 50;

export async function registerGroup(ctx: RegistrationContext): Promise<void> {
  const databaseUrl = ctx.config.databaseUrl;
  if (databaseUrl !== undefined && databaseUrl.trim() !== '') {
    const handle = createDb(databaseUrl);
    ctx.close.append(async () => {
      await handle.close();
    });
    await registerWorkspaceWriteRoutes(ctx.app, {
      ports: createV304aWritePorts(),
      workspaceRoot: ctx.config.workspaceRoot,
      resolveIdentity: createDrizzleWorkspaceIdentityResolver(handle.db),
    });
  } else {
    await registerWorkspaceWriteRoutes(ctx.app, {
      ports: createV304aWritePorts(),
      workspaceRoot: ctx.config.workspaceRoot,
    });
  }
}
