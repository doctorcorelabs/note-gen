// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// POST /api/plugins/import: import a plugin package from the
// browser-extracted entry listing (AD-1207, desain E1 seksi 5
// endpoint 4).
//
// Transport (desain E1 seksi 5 butir 1, AD-1193): JSON, never
// multipart. The browser extracts the ZIP (AD-1166 D-2) and sends
// { entries, archiveBytes, manifest, files: [{ path, content }] };
// files[].content is the extracted text source of the entry (JS,
// locale JSON, usage). The server never receives raw ZIP bytes.
// Body limit is 56 MiB (desain E1 seksi 5 butir 2): 50 MiB of
// extracted content allowed by the AD-1193 validator plus 10
// percent JSON escaping overhead plus 1 MiB for the manifest and
// the entry listing.
//
// Order of checks:
// 0. Kill-switch preHandler (step (g), desain E1 seksi 4.2.3):
//    when plugin_control.kill_switch_active is true the route
//    answers 503 plugin_disabled before this handler runs, so
//    no plugin row is read and nothing is written. The check
//    below (step 1) stays as the second layer.
// 1. Kill switch (defense in depth; the preHandler enforcer
//    landed in step (g)): when plugin_control.kill_switch_active
//    is true the answer is 503 plugin_disabled and nothing is
//    written. A missing control row reads as inactive.
// 2. Body shape: exactly { entries, archiveBytes, manifest,
//    files }, entries validated by parseValidatePackageBody
//    (AD-1193), files exactly [{ path, content }] (400
//    validation_failed with details.field on any other shape).
// 3. Manifest validation against the allowlist (desain E1 seksi
//    6): manifestVersion 1, id/name/version present, and every
//    declared permission key inside the known set. The terminal
//    permission is not in the set, so it is rejected by
//    construction, never by a special case (AD-14). A manifest
//    problem answers 400 validation_failed with
//    details.pluginError 'InvalidManifest'.
// 4. Package validation, re-run on the server before anything is
//    stored: validatePluginPackageEntries(entries, archiveBytes)
//    (AD-1193 limits: 20 MiB archive, 256 entries, 50 MiB total
//    extracted, 10 MiB per file). A package that fails validation
//    leaves no row behind (single transaction for the write, and
//    nothing is written before validation passes).
// 5. Worker entry limit (desain E1 seksi 5 butir 3): after
//    package validation passes, any single entry over 5 MiB
//    (byte length of the decoded content) rejects the whole
//    import with 413 payload_too_large / QuotaExceeded and no
//    row. The AD-1193 validator allows up to 10 MiB per file,
//    but the client worker refuses entries over 5 MiB at
//    initialize, so a 6-10 MiB entry would install a plugin
//    that can never run.
// 6. Single transaction: a plugin already installed with the
//    same version answers 409 already_exists; a different
//    version is stored as a pending activation (the active
//    version, manifest, and entry source stay untouched until
//    confirm-activation, step (e)+(f)); a new plugin is
//    inserted with source 'local'.
// Success is 201 { pluginId, version, contentHash }.
//
// contentHash is the SHA-256 hex of the canonical JSON of
// { manifest, files } with files sorted by path. The client never
// computes it on the web path: it echoes the hash the server
// issued (import response, installed list) back to
// confirm-activation, so the construction only has to be stable
// for identical input, which this is.
//
// pending_activation stores the pending package as
// { version, contentHash, manifest, entrySource, locale, usage },
// the same fields as the active row, so confirm-activation can
// promote it without re-reading the import body. The shape is
// recorded here because step (e)+(f) consumes it.
//
// Audit (desain E1 seksi 6): plugin_installed on success (in the
// same transaction as the insert/update); plugin_import_rejected
// when validation rejects the package (manifest, package, or
// entry-limit failure), best-effort and attributed to the
// manifest id when it is known. A 409 same-version conflict and
// a 503 kill-switch refusal are not validation rejections and
// write no import-rejected event.
//
// Error code plugin_disabled lives in the API_ERROR_CODES
// catalog (envelope.ts); the error constructor below uses the
// catalog literal directly.
//
// Auth: cookie session like every browser route (session + Origin
// + CSRF through the global hook). Every query is filtered by the
// user_id of the principal; no cross-user access. Fail closed:
// when the database is not configured the route answers 503
// service_unavailable.

import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import { auditEvents, pluginControl, pluginInstalls, type PluginPackageSnapshot } from '../db/schema/index.js';
import { AUDIT_EVENT_TYPES } from '../auth/values.js';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import { createPluginKillSwitchPreHandler } from './plugins-kill-switch-guard.js';
import {
  normalizePluginPackagePath,
  parseValidatePackageBody,
  validatePluginPackageEntries,
  type PluginPackageEntry,
} from '../services/plugins/package-validation.js';

export const PLUGIN_IMPORT_PATH = '/api/plugins/import';
export const PLUGIN_IMPORT_BODY_LIMIT_BYTES = 56 * 1024 * 1024;

// Worker entry limit (desain E1 seksi 5 butir 3): one entry over
// this size can never initialize on the client.
export const PLUGIN_IMPORT_ENTRY_LIMIT_BYTES = 5 * 1024 * 1024;

// Manifest permission allowlist (manifest.ts: the permission set
// intentionally has no terminal permission, AD-14, F8 seksi 5.2).
// The object there is strict, so a manifest declaring anything
// outside this set fails validation with InvalidManifest.
const MANIFEST_PERMISSION_ALLOWLIST = new Set([
  'records.read',
  'records.write',
  'chat.read',
  'chat.write',
  'ai.generate',
  'clipboard.write',
  'files.export',
  'editor.style',
  'editor.read',
  'editor.write',
  'notes.read',
  'attachments.read',
  'attachments.create',
  'notes.create',
  'notes.open',
  'notes.list',
  'notes.write',
  'notes.delete',
  'notes.move',
  'network.fetch',
]);

const MANIFEST_PLATFORMS = new Set(['desktop', 'ios', 'android', 'web']);

export interface PluginImportRouteDeps {
  // Drizzle handle, or null when no DATABASE_URL is configured.
  // Null fails closed with 503 per request, mirroring the
  // host-state routes: the route stays registered so the route
  // census is stable across boot variants.
  db: Database | null;
}

interface ImportFile {
  path: string;
  content: string;
}

interface ImportBody {
  entries: PluginPackageEntry[];
  archiveBytes: number;
  manifest: Record<string, unknown>;
  files: ImportFile[];
}

function requireDb(db: Database | null): Database {
  if (db === null) {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  return db;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bodyValidationError(field: string): never {
  throw ApiError.validation('Request validation failed.', { field });
}

function invalidManifestError(): never {
  throw new ApiError(400, 'validation_failed', 'The plugin package listing is not valid.', {
    details: { pluginError: 'InvalidManifest' },
  });
}

function quotaExceededError(): never {
  throw new ApiError(
    413,
    'payload_too_large',
    'The plugin package exceeds its size or count limit.',
    { details: { pluginError: 'QuotaExceeded' } },
  );
}

// Per-file and total caps for the stored resources map (E3,
// desain E3 seksi 3.4): the same 1 MiB / 5 MiB numbers as the
// storage caps (desain E3 seksi 2.4).
export const PLUGIN_IMPORT_RESOURCE_MAX_BYTES = 1 * 1024 * 1024;
export const PLUGIN_IMPORT_RESOURCES_TOTAL_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Collect the resource files a manifest references into the
 * stored resources map (E3, desain E3 seksi 3.4): language
 * message files (resources.languages[].messages), renderer
 * scripts (resources.codeBlockRenderers[].script), and renderer
 * assets (resources.codeBlockRenderers[].assets[]). Only paths
 * the manifest references are stored, keyed by their
 * normalized path, with the file content as base64 of its
 * UTF-8 bytes. A referenced file that is missing from the
 * package, or a malformed resources shape, is an incomplete
 * package (InvalidManifest); a single file over 1 MiB decoded,
 * or a map over 5 MiB total, rejects the whole import with 413
 * QuotaExceeded. A manifest without resources stores null.
 * Files the manifest does not reference are never stored, even
 * when they are in the package.
 */
export function collectPluginResources(
  manifest: Record<string, unknown>,
  byPath: Map<string, string>,
): Record<string, string> | null {
  const manifestResources = manifest['resources'];
  if (manifestResources === undefined) {
    return null;
  }
  if (!isRecord(manifestResources)) {
    invalidManifestError();
  }
  const referenced: string[] = [];
  const languages = manifestResources['languages'];
  if (languages !== undefined) {
    if (!Array.isArray(languages)) {
      invalidManifestError();
    }
    for (const language of languages) {
      if (!isRecord(language)) {
        invalidManifestError();
      }
      const messages = language['messages'];
      if (typeof messages !== 'string') {
        invalidManifestError();
      }
      referenced.push(messages);
    }
  }
  const renderers = manifestResources['codeBlockRenderers'];
  if (renderers !== undefined) {
    if (!Array.isArray(renderers)) {
      invalidManifestError();
    }
    for (const renderer of renderers) {
      if (!isRecord(renderer)) {
        invalidManifestError();
      }
      const script = renderer['script'];
      if (typeof script !== 'string') {
        invalidManifestError();
      }
      referenced.push(script);
      const assets = renderer['assets'];
      if (assets !== undefined) {
        if (!Array.isArray(assets)) {
          invalidManifestError();
        }
        for (const asset of assets) {
          if (typeof asset !== 'string') {
            invalidManifestError();
          }
          referenced.push(asset);
        }
      }
    }
  }
  if (referenced.length === 0) {
    return null;
  }
  const resources: Record<string, string> = {};
  let totalBytes = 0;
  for (const rawPath of referenced) {
    let normalized: string;
    try {
      normalized = normalizePluginPackagePath(rawPath);
    } catch {
      invalidManifestError();
    }
    // The same file referenced twice is stored once.
    if (resources[normalized] !== undefined) {
      continue;
    }
    const content = byPath.get(normalized);
    if (content === undefined) {
      invalidManifestError();
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > PLUGIN_IMPORT_RESOURCE_MAX_BYTES) {
      quotaExceededError();
    }
    totalBytes += bytes;
    if (totalBytes > PLUGIN_IMPORT_RESOURCES_TOTAL_MAX_BYTES) {
      quotaExceededError();
    }
    resources[normalized] = Buffer.from(content, 'utf8').toString('base64');
  }
  return resources;
}

function pluginDisabledError(): ApiError {
  return new ApiError(503, 'plugin_disabled', 'Plugins are disabled by the kill switch.', {
    retryable: true,
  });
}

/**
 * Validate the manifest structurally, including the permission
 * allowlist. Throws ApiError.validation (details.field) for a
 * malformed body shape and invalidManifestError (400 with
 * details.pluginError 'InvalidManifest') for a manifest that
 * fails the allowlist or the structural manifest rules.
 */
function validateManifest(manifest: unknown): Record<string, unknown> {
  if (!isRecord(manifest)) {
    bodyValidationError('manifest');
  }
  if (manifest['manifestVersion'] !== 1) {
    invalidManifestError();
  }
  const id = manifest['id'];
  if (typeof id !== 'string' || id.length === 0) {
    invalidManifestError();
  }
  const name = manifest['name'];
  if (typeof name !== 'string' || name.length === 0) {
    invalidManifestError();
  }
  const version = manifest['version'];
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    invalidManifestError();
  }
  const permissions = manifest['permissions'];
  if (permissions !== undefined) {
    if (!isRecord(permissions)) {
      invalidManifestError();
    }
    for (const [permission, declaration] of Object.entries(permissions)) {
      // Unknown permission, including 'terminal', is rejected by
      // construction: it is not in the allowlist (AD-14).
      if (!MANIFEST_PERMISSION_ALLOWLIST.has(permission) || !isRecord(declaration)) {
        invalidManifestError();
      }
    }
  }
  const entry = manifest['entry'];
  if (entry !== undefined && (typeof entry !== 'string' || !entry.endsWith('.js'))) {
    invalidManifestError();
  }
  const platforms = manifest['platforms'];
  if (platforms !== undefined) {
    if (!Array.isArray(platforms) || platforms.length === 0) {
      invalidManifestError();
    }
    for (const platform of platforms) {
      if (typeof platform !== 'string' || !MANIFEST_PLATFORMS.has(platform)) {
        invalidManifestError();
      }
    }
  }
  return manifest;
}

function parseImportBody(body: unknown): ImportBody {
  if (!isRecord(body)) {
    bodyValidationError('body');
  }
  for (const key of Object.keys(body)) {
    if (key !== 'entries' && key !== 'archiveBytes' && key !== 'manifest' && key !== 'files') {
      bodyValidationError(key);
    }
  }
  // entries + archiveBytes go through the AD-1193 body parser,
  // which enforces the exact entry shape.
  const { entries, archiveBytes } = parseValidatePackageBody({
    entries: body['entries'],
    archiveBytes: body['archiveBytes'],
  });
  const manifest = validateManifest(body['manifest']);
  const rawFiles = body['files'];
  if (!Array.isArray(rawFiles)) {
    bodyValidationError('files');
  }
  const files: ImportFile[] = [];
  const seenPaths = new Set<string>();
  for (let index = 0; index < rawFiles.length; index += 1) {
    const rawFile: unknown = rawFiles[index];
    const field = (key: string): string => `files[${index}].${key}`;
    if (!isRecord(rawFile)) {
      bodyValidationError(`files[${index}]`);
    }
    for (const key of Object.keys(rawFile)) {
      if (key !== 'path' && key !== 'content') {
        bodyValidationError(field(key));
      }
    }
    if (typeof rawFile['path'] !== 'string' || rawFile['path'].length === 0) {
      bodyValidationError(field('path'));
    }
    if (typeof rawFile['content'] !== 'string') {
      bodyValidationError(field('content'));
    }
    const normalized = normalizePluginPackagePath(rawFile['path'] as string);
    const folded = normalized.toLowerCase();
    if (seenPaths.has(folded)) {
      bodyValidationError(field('path'));
    }
    seenPaths.add(folded);
    files.push({ path: normalized, content: rawFile['content'] as string });
  }
  return { entries, archiveBytes, manifest, files };
}

/** SHA-256 hex of the canonical package content (see header). */
function computeContentHash(manifest: Record<string, unknown>, files: ImportFile[]): string {
  const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const canonical = JSON.stringify({ manifest, files: sortedFiles });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Best-effort plugin id for a rejected import whose body never
 * parsed: body.manifest.id when it is a non-empty string, else
 * undefined (recordImportRejected writes nothing then).
 */
function pluginIdOf(body: unknown): string | undefined {
  if (!isRecord(body)) {
    return undefined;
  }
  const manifest = body['manifest'];
  if (!isRecord(manifest)) {
    return undefined;
  }
  const pluginId = manifest['id'];
  return typeof pluginId === 'string' && pluginId.length > 0 ? pluginId : undefined;
}

/**
 * Best-effort plugin_import_rejected audit. The original
 * validation error is always rethrown afterwards, so an audit
 * write failure must never mask it.
 */
async function recordImportRejected(
  db: Database,
  userId: string,
  pluginId: string | undefined,
  reason: 'InvalidManifest' | 'QuotaExceeded',
): Promise<void> {
  if (pluginId === undefined) {
    return;
  }
  try {
    await db.insert(auditEvents).values({
      userId,
      actorUserId: userId,
      eventType: AUDIT_EVENT_TYPES.pluginImportRejected,
      ip: null,
      userAgent: null,
      metadata: { pluginId, reason },
    });
  } catch {
    // Audit is best-effort on the rejection path.
  }
}

/**
 * One shared package-shape validator for both jsonb package
 * columns (AD-1213): pending_activation (written by the import
 * step, no source stored) and previous_package (written by
 * confirm-activation, source always stored). A value that is not
 * a well-formed package parses as null. The source reads as null
 * when absent, so a staged pending package still parses;
 * callers that need a restorable snapshot require a non-null
 * source themselves. Extra keys are ignored, matching the
 * pending parser the lifecycle routes used in E1.
 */
export function parsePluginPackageSnapshot(value: unknown): PluginPackageSnapshot | null {
  if (!isRecord(value)) {
    return null;
  }
  if (typeof value['version'] !== 'string' || typeof value['contentHash'] !== 'string') {
    return null;
  }
  if (!isRecord(value['manifest'])) {
    return null;
  }
  const entrySource = value['entrySource'];
  if (entrySource !== null && typeof entrySource !== 'string') {
    return null;
  }
  const locale = value['locale'];
  if (locale !== null && !isRecord(locale)) {
    return null;
  }
  const usage = value['usage'];
  if (usage !== null && typeof usage !== 'string') {
    return null;
  }
  const source = value['source'];
  if (source !== undefined && source !== null && typeof source !== 'string') {
    return null;
  }
  return {
    version: value['version'],
    contentHash: value['contentHash'],
    source: (source as string | null) ?? null,
    manifest: value['manifest'],
    entrySource: entrySource as string | null,
    locale: locale as Record<string, unknown> | null,
    usage: usage as string | null,
  };
}

export async function registerPluginImportRoutes(
  app: FastifyInstance,
  deps: PluginImportRouteDeps,
): Promise<void> {
  app.post(
    PLUGIN_IMPORT_PATH,
    {
      config: { requiresAuth: true },
      bodyLimit: PLUGIN_IMPORT_BODY_LIMIT_BYTES,
      preHandler: [createPluginKillSwitchPreHandler(deps.db)],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const db = requireDb(deps.db);
      try {
        // Kill switch, defense in depth (the preHandler enforcer
        // landed in step (g)): refuse before touching any plugin
        // table when the switch is active. A missing control row
        // reads as inactive.
        const [control] = await db
          .select()
          .from(pluginControl)
          .where(eq(pluginControl.id, 1))
          .limit(1);
        if (control?.killSwitchActive === true) {
          throw pluginDisabledError();
        }

        // parseImportBody rejects the manifest, the entry listing,
        // and the body shape before anything is stored. Those
        // rejections are validation rejections too (F1), so they
        // write the plugin_import_rejected audit best-effort
        // (pluginId from body.manifest.id when it is known) and
        // rethrow the original error unchanged: the 400 to the
        // client is the same, and an audit write failure never
        // changes it.
        let parsed: ImportBody;
        try {
          parsed = parseImportBody(request.body);
        } catch (error) {
          if (error instanceof ApiError) {
            await recordImportRejected(
              db,
              principal.userId,
              pluginIdOf(request.body),
              error.code === 'payload_too_large' ? 'QuotaExceeded' : 'InvalidManifest',
            );
          }
          throw error;
        }
        const manifest = parsed.manifest;
        const pluginId = manifest['id'] as string;
        const version = manifest['version'] as string;

        // Re-run package validation on the server before storing
        // anything. A failure leaves no row behind: nothing below
        // writes before this passes.
        try {
          validatePluginPackageEntries(parsed.entries, parsed.archiveBytes);
        } catch (error) {
          if (error instanceof ApiError) {
            await recordImportRejected(
              db,
              principal.userId,
              pluginId,
              error.code === 'payload_too_large' ? 'QuotaExceeded' : 'InvalidManifest',
            );
          }
          throw error;
        }

        // Worker entry limit, enforced after package validation
        // passes (desain E1 seksi 5 butir 3): the byte length of
        // the decoded content of any single entry.
        for (const file of parsed.files) {
          if (Buffer.byteLength(file.content, 'utf8') > PLUGIN_IMPORT_ENTRY_LIMIT_BYTES) {
            await recordImportRejected(db, principal.userId, pluginId, 'QuotaExceeded');
            quotaExceededError();
          }
        }

        // Resolve the entry source from the manifest entry file.
        // A manifest entry with no matching file is an incomplete
        // package.
        const byPath = new Map(parsed.files.map((file) => [file.path, file.content]));
        let entrySource: string | null = null;
        const manifestEntry = manifest['entry'];
        if (typeof manifestEntry === 'string') {
          const found = byPath.get(normalizePluginPackagePath(manifestEntry));
          if (found === undefined) {
            await recordImportRejected(db, principal.userId, pluginId, 'InvalidManifest');
            invalidManifestError();
          }
          entrySource = found;
        }

        // Resolve locale payloads from the manifest locales map.
        // A locale file that is missing or not JSON is an
        // incomplete package. No manifest field names a usage
        // file, so usage stays null until E2/E3 decides its
        // transport.
        let locale: Record<string, unknown> | null = null;
        const manifestLocales = manifest['locales'];
        if (isRecord(manifestLocales)) {
          locale = {};
          for (const [localeName, localePath] of Object.entries(manifestLocales)) {
            if (typeof localePath !== 'string') {
              await recordImportRejected(db, principal.userId, pluginId, 'InvalidManifest');
              invalidManifestError();
            }
            const content = byPath.get(normalizePluginPackagePath(localePath));
            if (content === undefined) {
              await recordImportRejected(db, principal.userId, pluginId, 'InvalidManifest');
              invalidManifestError();
            }
            try {
              locale[localeName] = JSON.parse(content) as unknown;
            } catch {
              await recordImportRejected(db, principal.userId, pluginId, 'InvalidManifest');
              invalidManifestError();
            }
          }
        }

        const contentHash = computeContentHash(manifest, parsed.files);

        // Resolve resource payloads from manifest.resources
        // (E3, desain E3 seksi 3.4). A rejection here is a
        // validation rejection like the manifest and package
        // rejections above: it writes plugin_import_rejected
        // best-effort and rethrows the original error unchanged.
        let resources: Record<string, string> | null;
        try {
          resources = collectPluginResources(manifest, byPath);
        } catch (error) {
          if (error instanceof ApiError) {
            await recordImportRejected(
              db,
              principal.userId,
              pluginId,
              error.code === 'payload_too_large' ? 'QuotaExceeded' : 'InvalidManifest',
            );
          }
          throw error;
        }

        const pendingActivation = {
          version,
          contentHash,
          manifest,
          entrySource,
          locale,
          usage: null,
          resources,
        };

        const result = await db.transaction(async (tx) => {
          const [existing] = await tx
            .select()
            .from(pluginInstalls)
            .where(
              and(
                eq(pluginInstalls.userId, principal.userId),
                eq(pluginInstalls.pluginId, pluginId),
              ),
            )
            .limit(1);
          if (existing !== undefined && existing.version === version) {
            throw new ApiError(409, 'already_exists', 'The plugin is already installed with this version.', {
              details: { pluginId, version },
            });
          }
          if (existing !== undefined) {
            // A different version becomes a pending activation:
            // the active version, manifest, and entry source stay
            // untouched until confirm-activation (step (e)+(f)).
            await tx
              .update(pluginInstalls)
              .set({ pendingActivation })
              .where(eq(pluginInstalls.id, existing.id));
          } else {
            await tx.insert(pluginInstalls).values({
              userId: principal.userId,
              pluginId,
              version,
              contentHash,
              source: 'local',
              manifest,
              entrySource,
              locale,
              usage: null,
              resources,
              previousVersion: null,
              pendingActivation: null,
            });
          }
          await tx.insert(auditEvents).values({
            userId: principal.userId,
            actorUserId: principal.userId,
            eventType: AUDIT_EVENT_TYPES.pluginInstalled,
            ip: null,
            userAgent: null,
            metadata: { pluginId, version, source: 'local' },
          });
          return { pluginId, version, contentHash };
        });

        return reply.code(201).send(successEnvelope(result));
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
