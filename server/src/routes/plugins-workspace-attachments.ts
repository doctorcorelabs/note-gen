// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Workspace attachments routes for plugins (E3, desain E3
// seksi 3.6 and 3.7, draf AD-1217). Three routes, registration
// adapter in plugins-workspace-attachments.registration.ts,
// rank 166, requiresAuth true, standard envelope.
//
//   GET  /api/plugins/workspace/attachments
//   POST /api/plugins/workspace/attachments
//   GET  /api/plugins/workspace/notes/preview-chunk
//
// Preview-chunk lives in this group, not the notes group,
// because it reads attachment/document bytes, not notes: its
// caller is the documentPreviews path (broker.ts
// readPluginPreviewChunk), and it demands attachments.read,
// not notes.read (desain E3 seksi 3.6 butir 4).
//
// The check order, the server-derived root, the ignored
// workspaceRoot, and the opaque workspaceId lookup key are the
// same as the notes group (desain E3 seksi 3.7): see
// plugins-workspace-notes.ts, whose resolvePluginWorkspaceContext
// this file reuses instead of duplicating the enforcement.
//
// Attachments: only png, jpg, jpeg, gif, webp, pdf, txt, csv
// (broker rule, broker.ts normalizeAttachmentPath). Anything
// else is 400 before touching disk. Create decodes at most
// 1 MiB (413 above that); a read above 1 MiB answers 413
// before the bytes are read into memory (stat first, then
// read). A create that finds the file already there answers
// 409 already_exists without overwriting. POST bodyLimit is
// 2 MiB. POST answers 201 { path, size } and audits
// plugin_attachment_created; GET is not audited.
//
// Preview-chunk: query relativePath, offset, and length are all
// required. offset is a safe integer >= 0, length is 1 to
// 1.048.576 (broker numbers). An offset at or beyond the end of
// the file answers 400; a length that runs past the end of the
// file returns the remaining bytes with 200, not a 413. The
// path needs no .md suffix (the broker appends and strips it),
// but traversal and .notegen segments are still rejected.
//
// Rate-limit meter (desain E3 seksi 6 R7, plafon AD-1192 D-4):
// the meter is attached by the integration step (S3) as an
// extra preHandler on these routes, after the kill-switch
// preHandler. The attach point is this file's register function:
// each app route call below takes its preHandler array there, so
// the meter slots into the same array without touching handler
// logic. No meter lives in this file.

import { constants as fsConstants, lstat, mkdir, open, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import { AUDIT_EVENT_TYPES } from '../auth/values.js';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import {
  InvalidWorkspacePathError,
  WorkspaceRootUnavailableError,
  WorkspaceSymlinkError,
  assertNoSymlinkComponents,
  validateWorkspacePath,
} from '../lib/paths.js';
import { createPluginKillSwitchPreHandler } from './plugins-kill-switch-guard.js';
import {
  normalizePluginWorkspacePath,
  recordPluginWorkspaceAudit,
  resolvePluginWorkspaceContext,
  type PluginWorkspaceRouteDeps,
} from './plugins-workspace-notes.js';
import { rejectUnknownFields, requireJsonObject } from '../services/workspace/write-guards.js';

export const PLUGIN_WORKSPACE_ATTACHMENTS_PATH = '/api/plugins/workspace/attachments';
export const PLUGIN_WORKSPACE_PREVIEW_CHUNK_PATH = '/api/plugins/workspace/notes/preview-chunk';

export const PLUGIN_ATTACHMENT_EXTENSIONS = [
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'pdf',
  'txt',
  'csv',
] as const;
export const PLUGIN_ATTACHMENT_MAX_BYTES = 1 * 1024 * 1024;
export const PLUGIN_ATTACHMENTS_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
export const PLUGIN_PREVIEW_CHUNK_MAX_LENGTH = 1_048_576;
export const PLUGIN_WORKSPACE_ID_MAX_CHARS = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireDb(db: Database | null): Database {
  if (db === null) {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  return db;
}

function quotaExceededError(details: Record<string, unknown>): ApiError {
  return new ApiError(413, 'payload_too_large', 'The plugin attachment is too large.', {
    details: { pluginError: 'QuotaExceeded', ...details },
  });
}

function mapPathError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }
  if (error instanceof InvalidWorkspacePathError) {
    return ApiError.invalidPath();
  }
  if (error instanceof WorkspaceSymlinkError) {
    return ApiError.notFound();
  }
  if (error instanceof WorkspaceRootUnavailableError) {
    return ApiError.serviceUnavailable('The workspace is not available.');
  }
  throw error;
}

/**
 * Attachment path normalization: the workspace path rules
 * (NFC, no leading '/', no drive, no empty/./.. segment, no
 * .notegen segment) plus the broker extension allowlist. The
 * extension is matched case-insensitively, like the broker.
 */
export function normalizePluginAttachmentPath(value: unknown, field = 'relativePath'): string {
  const normalized = normalizePluginWorkspacePath(value, field, false);
  const extension = normalized.split('.').pop()?.toLowerCase() ?? '';
  if (
    !(PLUGIN_ATTACHMENT_EXTENSIONS as readonly string[]).includes(extension) ||
    !normalized.includes('.')
  ) {
    throw ApiError.validation('The attachment extension is not allowed.', { field });
  }
  return normalized;
}

/**
 * Strict base64 decoding for attachment creates. Buffer.from
 * is lenient (it skips characters it does not recognize), so
 * the shape is checked first: canonical alphabet, length a
 * multiple of 4, at most two '=' padding characters, and the
 * re-encoded form must equal the input. An empty string decodes
 * to an empty file and is allowed.
 */
export function decodeAttachmentBase64(value: unknown, field = 'base64'): Buffer {
  if (typeof value !== 'string') {
    throw ApiError.validation('The attachment content is not valid base64.', { field });
  }
  if (
    value !== '' &&
    (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
  ) {
    throw ApiError.validation('The attachment content is not valid base64.', { field });
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw ApiError.validation('The attachment content is not valid base64.', { field });
  }
  return decoded;
}

function queryRecord(request: FastifyRequest): Record<string, unknown> {
  const query = request.query as unknown;
  return typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {};
}

function parseRequiredString(value: unknown, field: string, maxChars?: number): string {
  if (typeof value !== 'string' || value === '') {
    throw ApiError.validation(`The ${field} is required.`, { field });
  }
  if (maxChars !== undefined && value.length > maxChars) {
    throw ApiError.validation(`The ${field} is too long.`, { field });
  }
  return value;
}

function parsePluginIdQuery(request: FastifyRequest): string {
  return parseRequiredString(queryRecord(request)['pluginId'], 'pluginId');
}

function parseWorkspaceIdQuery(request: FastifyRequest): string {
  return parseRequiredString(
    queryRecord(request)['workspaceId'],
    'workspaceId',
    PLUGIN_WORKSPACE_ID_MAX_CHARS,
  );
}

/**
 * Preview-chunk query parsing (pure, unit-tested): all three
 * fields are required. offset is a safe integer >= 0, length is
 * 1 to 1.048.576. Anything else is 400 validation_failed
 * naming the field.
 */
export function parsePreviewChunkQuery(request: FastifyRequest): {
  relativePath: string;
  offset: number;
  length: number;
} {
  const query = queryRecord(request);
  const relativePath = normalizePluginWorkspacePath(query['relativePath'], 'relativePath', false);
  const offsetRaw = query['offset'];
  const lengthRaw = query['length'];
  if (typeof offsetRaw !== 'string' || !/^\d+$/.test(offsetRaw)) {
    throw ApiError.validation('The offset query is not valid.', { field: 'offset' });
  }
  if (typeof lengthRaw !== 'string' || !/^\d+$/.test(lengthRaw)) {
    throw ApiError.validation('The length query is not valid.', { field: 'length' });
  }
  const offset = Number(offsetRaw);
  const length = Number(lengthRaw);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw ApiError.validation('The offset query is not valid.', { field: 'offset' });
  }
  if (!Number.isSafeInteger(length) || length < 1 || length > PLUGIN_PREVIEW_CHUNK_MAX_LENGTH) {
    throw ApiError.validation('The length query is not valid.', { field: 'length' });
  }
  return { relativePath, offset, length };
}

async function readFileNoFollow(fsPath: string): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(fsPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = (error as { code?: unknown }).code;
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR' || code === 'ENAMETOOLONG') {
        return null;
      }
    }
    throw error;
  }
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function resolveAttachmentFsPath(root: string, path: string): Promise<string> {
  try {
    const validated = validateWorkspacePath(path, {});
    return await assertNoSymlinkComponents(root, validated);
  } catch (error) {
    throw mapPathError(error);
  }
}

async function statAttachmentFile(
  root: string,
  path: string,
): Promise<{ fsPath: string; size: number }> {
  const fsPath = await resolveAttachmentFsPath(root, path);
  let stats;
  try {
    stats = await lstat(fsPath);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = (error as { code?: unknown }).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG') {
        throw ApiError.notFound('The attachment was not found.');
      }
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw ApiError.notFound('The attachment was not found.');
  }
  return { fsPath, size: stats.size };
}

export async function registerPluginWorkspaceAttachmentsRoutes(
  app: FastifyInstance,
  deps: PluginWorkspaceRouteDeps,
): Promise<void> {
  // Rate-limit meter attach point (S3 integration): the D-4
  // meter preHandler slots into each preHandler array below,
  // after createPluginKillSwitchPreHandler, without touching
  // the handlers. The egress onSend hook counts the serialized
  // response bytes. The meter arrives through deps.meter on
  // the shared PluginWorkspaceRouteDeps.
  const killSwitchPreHandler = createPluginKillSwitchPreHandler(deps.db);
  const meter = deps.meter;
  const meterPreHandler = meter === undefined ? [] : [meter.preHandler];
  const meterOnSend = meter === undefined ? {} : { onSend: [meter.onSend] };

  // GET /api/plugins/workspace/attachments
  app.get(
    PLUGIN_WORKSPACE_ATTACHMENTS_PATH,
    {
      config: { requiresAuth: true },
      preHandler: [killSwitchPreHandler, ...meterPreHandler],
      ...meterOnSend,
    },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const pluginId = parsePluginIdQuery(request);
      const workspaceId = parseWorkspaceIdQuery(request);
      const path = normalizePluginAttachmentPath(queryRecord(request)['relativePath']);
      const db = requireDb(deps.db);
      try {
        const context = await resolvePluginWorkspaceContext(deps, principal, pluginId, workspaceId, [
          { permission: 'attachments.read', paths: [path] },
        ]);
        const { fsPath, size } = await statAttachmentFile(context.root, path);
        // The 1 MiB read cap is enforced from the stat, before
        // the bytes are read into memory.
        if (size > PLUGIN_ATTACHMENT_MAX_BYTES) {
          throw quotaExceededError({ path, size });
        }
        const bytes = await readFileNoFollow(fsPath);
        if (bytes === null) {
          throw ApiError.notFound('The attachment was not found.');
        }
        return successEnvelope({ path, size: bytes.length, base64: bytes.toString('base64') });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  // POST /api/plugins/workspace/attachments
  app.post(
    PLUGIN_WORKSPACE_ATTACHMENTS_PATH,
    {
      config: { requiresAuth: true },
      bodyLimit: PLUGIN_ATTACHMENTS_BODY_LIMIT_BYTES,
      preHandler: [killSwitchPreHandler, ...meterPreHandler],
      ...meterOnSend,
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const body = requireJsonObject(request.body);
      rejectUnknownFields(body, ['relativePath', 'base64', 'workspaceId', 'workspaceRoot', 'pluginId']);
      const pluginId = parseRequiredString(body['pluginId'], 'pluginId');
      const workspaceId = parseRequiredString(
        body['workspaceId'],
        'workspaceId',
        PLUGIN_WORKSPACE_ID_MAX_CHARS,
      );
      const path = normalizePluginAttachmentPath(body['relativePath']);
      const decoded = decodeAttachmentBase64(body['base64']);
      if (decoded.length > PLUGIN_ATTACHMENT_MAX_BYTES) {
        throw quotaExceededError({ path, size: decoded.length });
      }
      const db = requireDb(deps.db);
      try {
        const context = await resolvePluginWorkspaceContext(deps, principal, pluginId, workspaceId, [
          { permission: 'attachments.create', paths: [path] },
        ]);
        const fsPath = await resolveAttachmentFsPath(context.root, path);
        await mkdir(dirname(fsPath), { recursive: true });
        try {
          await writeFile(fsPath, decoded, { flag: 'wx' });
        } catch (error) {
          if (typeof error === 'object' && error !== null && 'code' in error) {
            const code = (error as { code?: unknown }).code;
            if (code === 'EEXIST') {
              throw ApiError.alreadyExists('The attachment already exists.');
            }
          }
          throw error;
        }
        await recordPluginWorkspaceAudit(
          db,
          request,
          principal.userId,
          AUDIT_EVENT_TYPES.pluginAttachmentCreated,
          { pluginId, path },
        );
        return reply.code(201).send(successEnvelope({ path, size: decoded.length }));
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  // GET /api/plugins/workspace/notes/preview-chunk
  app.get(
    PLUGIN_WORKSPACE_PREVIEW_CHUNK_PATH,
    {
      config: { requiresAuth: true },
      preHandler: [killSwitchPreHandler, ...meterPreHandler],
      ...meterOnSend,
    },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const pluginId = parsePluginIdQuery(request);
      const workspaceId = parseWorkspaceIdQuery(request);
      const chunk = parsePreviewChunkQuery(request);
      const db = requireDb(deps.db);
      try {
        const context = await resolvePluginWorkspaceContext(deps, principal, pluginId, workspaceId, [
          { permission: 'attachments.read', paths: [chunk.relativePath] },
        ]);
        const { fsPath, size } = await statAttachmentFile(context.root, chunk.relativePath);
        if (size === 0 || chunk.offset >= size) {
          throw ApiError.validation('The preview offset is outside the file.', {
            field: 'offset',
          });
        }
        // A length past the end of the file returns the
        // remaining bytes with 200, not a 413.
        const toRead = Math.min(chunk.length, size - chunk.offset);
        const handle = await open(fsPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        try {
          const buffer = Buffer.alloc(toRead);
          await handle.read(buffer, 0, toRead, chunk.offset);
          return successEnvelope({ base64: buffer.toString('base64') });
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
