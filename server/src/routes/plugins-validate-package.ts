// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// POST /api/plugins/validate-package: validate a plugin package
// entry listing (AD-1193, DA-14-N04).
//
// Transport (AD-1193 D-1): JSON through the invoke router, carrying
// the entry listing, never ZIP bytes. The browser extracts the
// archive (AD-1166 D-2) and sends { entries, archiveBytes }; the
// server validates the listing as sent and never sees the bytes.
// Multipart upload of a raw ZIP is rejected by design (the route
// only accepts a JSON body; there is no multipart parser here).
//
// Body (AD-1193 D-3): exactly { entries: PluginPackageEntry[],
// archiveBytes: number }, each entry exactly { path: string,
// uncompressedSize: number, compressedSize: number, isDirectory:
// boolean, isSymlink: boolean }. archiveBytes is required: the
// module needs it for the 20 MiB archive limit. The 256-entry cap
// is enforced by the module itself.
//
// Response: the standard envelope carrying
// { totalUncompressedBytes: number, entryCount: number } on
// success. On failure the module error kind, mapped to the wire
// catalog: 400 validation_failed with details.pluginError
// 'InvalidManifest' for structural problems, 413 payload_too_large
// with details.pluginError 'QuotaExceeded' for size and count
// limits. A malformed body answers 400 validation_failed with
// details.field naming the rejected field.
//
// Auth: cookie session like every browser route (session + Origin
// + CSRF through the global hook). No workspace is involved, so
// the handler only needs the authenticated principal, not a user
// row or a store.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import {
  parseValidatePackageBody,
  validatePluginPackageEntries,
} from '../services/plugins/package-validation.js';

export const PLUGIN_VALIDATE_PACKAGE_PATH = '/api/plugins/validate-package';
export const PLUGIN_VALIDATE_PACKAGE_BODY_LIMIT_BYTES = 1024 * 1024;

export async function registerPluginValidatePackageRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    PLUGIN_VALIDATE_PACKAGE_PATH,
    { config: { requiresAuth: true }, bodyLimit: PLUGIN_VALIDATE_PACKAGE_BODY_LIMIT_BYTES },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const body = parseValidatePackageBody(request.body);
      return successEnvelope(validatePluginPackageEntries(body.entries, body.archiveBytes));
    },
  );
}
