// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Plugin package validation registration adapter (AD-1193;
// desain registrasi programatik section 3.3, rank 155). Wires the
// POST /api/plugins/validate-package route (routes/
// plugins-validate-package.ts): JSON entry-listing validation for
// a plugin package, transport JSON through the invoke router.
//
// Deps: none. Auth is enforced by the global hook (the route sets
// requiresAuth: true); the route needs no store, no auth context,
// and no config, so it registers unconditionally.

import type { RegistrationContext } from '../registration/context.js';
import { registerPluginValidatePackageRoutes } from './plugins-validate-package.js';

export const REGISTRATION_ID = 'plugins-validate-package' as const;
export const REGISTRATION_ORDER = 155;

export async function registerGroup(ctx: RegistrationContext): Promise<void> {
  await registerPluginValidatePackageRoutes(ctx.app);
}
