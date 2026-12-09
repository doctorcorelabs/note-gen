// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Workspace notes routes for plugins (E3, desain E3 seksi 3.5
// and 3.7, draf AD-1217). Six routes, registration adapter in
// plugins-workspace-notes.registration.ts, rank 165,
// requiresAuth true, standard envelope.
//
//   POST   /api/plugins/workspace/notes/open-or-create
//   GET    /api/plugins/workspace/notes
//   GET    /api/plugins/workspace/notes/list
//   PUT    /api/plugins/workspace/notes
//   DELETE /api/plugins/workspace/notes
//   POST   /api/plugins/workspace/notes/move
//
// All six routes use the existing workspace services with a
// server-derived root: createWorkspaceReader for read/list/stat,
// WorkspaceWriteService.putFile for write/open-or-create, and
// direct filesystem calls behind assertNoSymlinkComponents for
// delete/move (there is no standalone move service to reuse; the
// workspace-move route rewrites links across the workspace,
// which is out of scope for a plugin move). No new file service.
//
// Order of checks (desain E3 seksi 3.7 butir 7, binding):
// 0. Global auth hook (session + Origin + CSRF) runs first.
// 1. Kill-switch preHandler (shared guard): 503 plugin_disabled
//    while the switch is active, before the handler runs.
// 2. Parse path/body/query: 400 validation_failed.
// 3. Second-layer kill-switch check in the handler: 503.
// 4. Phase gate: 403 plugin_phase_off while the phase is below
//    p2 (isPhaseAtLeastP2, shared with the storage routes).
// 5. Plugin row for this user: 404 not_found when not installed.
// 6. Host-state row + permission/enablement: 403 forbidden when
//    the row is missing, the slice is missing, the enablement is
//    not workspace/all-workspaces, the permission is not granted,
//    or the target path is outside every grant path.
// 7. File existence / revision guard: 404/409.
// 8. 200/201.
//
// The server NEVER uses workspaceRoot from the client (desain
// E3 seksi 3.7 butir 1): the field is accepted and ignored,
// never read as a path, never joined, never logged. The root
// comes from resolveWorkspaceRoot over the session identity.
// workspaceId (opaque, query for GET, body field for
// POST/PUT/DELETE) is only the lookup key for the
// plugin_host_state row; it is never a file or directory
// selector. pluginId travels the same way (query for GET, body
// field for mutations): the broker passes it through the invoke
// arguments, and the server requires it, because without it
// there is no plugin row to check (step 5) and no permission
// slice to check (step 6). A request without pluginId answers
// 400; a plugin that is not installed answers 404.
//
// Permission mapping (desain E3 seksi 3.7 butir 3): read note
// notes.read, list notes.list, write notes.write, delete
// notes.delete, move notes.move, open-or-create notes.create +
// notes.open (both). A grant with no paths (or an empty paths
// list) covers the whole workspace; otherwise the target must
// equal a grant path or sit under grant/ (pathIsWithin, broker
// rule). The manifest scope of the permission (workspace-file,
// workspace-files, workspace-folder) is read from the installed
// manifest when present; workspace-file/files demand an exact
// path match, workspace-folder the prefix rule. The server does
// NOT check the manifest fingerprint: enablement, granted, and
// path are the server-side checks the design puts here.
//
// Notes are at most 2 MiB (MAX_NOTE_BYTES, broker rule). A read
// above 2 MiB answers 413; a write or open-or-create above 2
// MiB answers 413 before writing. BodyLimit PUT/POST notes is
// 4 MiB (2 MiB content + JSON escaping overhead).
//
// Path normalization follows normalizeRelativeMarkdownPath
// (broker.ts): NFC, no leading '/', no drive, no empty/./..
// segments, no .notegen segment, must end .md; anything else is
// 400 validation_failed. The server revision is a string and is
// returned as-is (desain E3 seksi 3.5 butir 6); the client type
// change from number to string is client work, not server work.
//
// Idempotency of open-or-create is at the FILE level: an
// existing file answers opened-existing without writing, even
// when the idempotencyKey or the initialContent differs. The
// key is validated (string, at most 256 characters) and is only
// recorded in audit metadata when the call really creates.
// EditorBusy is NOT a server error: the broker refuses while an
// editor holds the path; the server only enforces the revision
// guard (409 on a stale expectedRevision).
//
// Audit (desain E3 seksi 3.7 butir 8): plugin_note_written,
// plugin_note_deleted, plugin_note_moved, plugin_note_created
// (only when open-or-create really creates). Metadata carries
// { pluginId, path } (or { pluginId, from, to } for move, plus
// idempotencyKey only on a real create). Note content NEVER
// enters audit. Reads, lists, and preview-chunk are not
// audited. The audit insert is best-effort after the file
// operation: the file write already happened, so a failed audit
// write must not turn a success into a 503.
//
// Rate-limit meter (desain E3 seksi 6 R7, plafon AD-1192 D-4):
// the meter is attached by the integration step (S3) as an
// extra preHandler on these routes, after the kill-switch
// preHandler. The attach point is this file's register function:
// each app route call below takes its preHandler array there, so
// the meter slots into the same array without touching handler
// logic. No meter lives in this file.
//
// Shared helpers in this file (exported for the attachments
// group and for the specs): path normalization, the grant
// prefix rule, the control/plugin/host-state enforcement, and
// the workspace context resolution. The attachments group
// imports them from here instead of duplicating the checks.

import { link, lstat, mkdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import { auditEvents, pluginControl, pluginHostState, pluginInstalls } from '../db/schema/index.js';
import { AUDIT_EVENT_TYPES } from '../auth/values.js';
import { getPrincipal, type SessionPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import {
  InvalidWorkspacePathError,
  WorkspaceRootUnavailableError,
  WorkspaceSymlinkError,
  assertNoSymlinkComponents,
  validateWorkspacePath,
} from '../lib/paths.js';
import { createWorkspaceReader, type WorkspaceReaderDeps } from '../services/workspace/read.js';
import { resolveWorkspaceRoot } from '../services/workspace/roots.js';
import { createPluginKillSwitchPreHandler } from './plugins-kill-switch-guard.js';
import type { PluginMeter } from '../middleware/plugin-meter.js';
import { isPhaseAtLeastP2 } from './plugins-storage.js';
import { createV304aWritePorts } from '../services/workspace/write-adapter.js';
import { WorkspaceWriteService } from '../services/workspace/write-file.js';
import {
  rejectUnknownFields,
  requireJsonObject,
  type HeaderGuard,
} from '../services/workspace/write-guards.js';
import type {
  WorkspaceIdentity,
  WorkspaceIdentityResolver,
  WorkspaceWritePorts,
} from '../services/workspace/write-ports.js';

export const PLUGIN_WORKSPACE_NOTES_OPEN_OR_CREATE_PATH =
  '/api/plugins/workspace/notes/open-or-create';
export const PLUGIN_WORKSPACE_NOTES_PATH = '/api/plugins/workspace/notes';
export const PLUGIN_WORKSPACE_NOTES_LIST_PATH = '/api/plugins/workspace/notes/list';
export const PLUGIN_WORKSPACE_NOTES_MOVE_PATH = '/api/plugins/workspace/notes/move';

// Broker cap (broker.ts MAX_NOTE_BYTES), enforced server-side too.
export const PLUGIN_NOTE_MAX_BYTES = 2 * 1024 * 1024;
export const PLUGIN_NOTES_BODY_LIMIT_BYTES = 4 * 1024 * 1024;
export const PLUGIN_NOTE_LIST_DEFAULT_LIMIT = 200;
export const PLUGIN_NOTE_LIST_MAX_LIMIT = 1000;
export const PLUGIN_NOTE_CURSOR_MAX_CHARS = 8192;
export const PLUGIN_IDEMPOTENCY_KEY_MAX_CHARS = 256;
export const PLUGIN_WORKSPACE_ID_MAX_CHARS = 128;

export interface PluginWorkspaceRouteDeps {
  // Drizzle handle, or null when no DATABASE_URL is configured.
  // Null fails closed with 503 per request, mirroring the
  // host-install routes: the route stays registered so the route
  // census is stable across boot variants.
  db: Database | null;
  // Session-to-workspace identity resolver. Absent means every
  // workspace operation answers 503 (fail-closed).
  resolveIdentity?: WorkspaceIdentityResolver;
  // Fase 2, S-P0-13 (AD-1112 D1): the PARENT workspace root. The
  // per-workspace directory is derived per request with
  // resolveWorkspaceRoot; the routes never see the parent itself.
  workspaceRoot: string | undefined;
  // Write ports for the WorkspaceWriteService. Defaults to the
  // V3-04a ports (createV304aWritePorts) when not provided.
  ports?: WorkspaceWritePorts;
  // D-4 rate-limit meter (E3 integration, desain E3 seksi 9).
  // Optional: production registration always supplies it;
  // direct route registration without it (route specs) runs
  // unmetered, the search checkFuzzyRateLimit precedent.
  meter?: PluginMeter;
}

export type PluginWorkspacePermission =
  | 'notes.read'
  | 'notes.list'
  | 'notes.write'
  | 'notes.delete'
  | 'notes.move'
  | 'notes.create'
  | 'notes.open'
  | 'attachments.read'
  | 'attachments.create';

export interface PluginPermissionCheck {
  permission: PluginWorkspacePermission;
  paths: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireDb(db: Database | null): Database {
  if (db === null) {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  return db;
}

function pluginDisabledError(): ApiError {
  return new ApiError(503, 'plugin_disabled', 'Plugins are disabled by the kill switch.', {
    retryable: true,
  });
}

function pluginPhaseOffError(): ApiError {
  return new ApiError(
    403,
    'plugin_phase_off',
    'Plugin workspace is not available while the plugin phase is below p2.',
  );
}

function quotaExceededError(details: Record<string, unknown>): ApiError {
  return new ApiError(413, 'payload_too_large', 'The plugin workspace payload is too large.', {
    details: { pluginError: 'QuotaExceeded', ...details },
  });
}

function userAgentOf(request: FastifyRequest): string | null {
  const value = request.headers['user-agent'];
  if (typeof value === 'string' && value !== '') {
    return value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Path normalization (broker normalizeRelativeMarkdownPath).
// ---------------------------------------------------------------------------

/**
 * Normalize a client-supplied workspace-relative path the way
 * the broker does: NFC, trimmed, backslashes to slashes, no
 * leading '/', no drive letter, no empty/./.. segment, no
 * .notegen segment, and (for notes) a .md suffix. Anything else
 * is 400 validation_failed naming the field. Forward-slash runs
 * are NOT collapsed: 'a//b.md' has an empty segment and is
 * rejected, exactly like the broker.
 */
export function normalizePluginWorkspacePath(
  value: unknown,
  field: string,
  requireMarkdown: boolean,
): string {
  if (typeof value !== 'string') {
    throw ApiError.validation('The workspace path is not valid.', { field });
  }
  const normalized = value.normalize('NFC').trim().replace(/\\/g, '/');
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split('/').some((part) => part === '' || part === '.' || part === '..') ||
    normalized.split('/').some((part) => part.toLowerCase() === '.notegen') ||
    (requireMarkdown && !normalized.toLowerCase().endsWith('.md'))
  ) {
    throw ApiError.validation('The workspace path is not valid.', { field });
  }
  return normalized;
}

export function normalizePluginNotePath(value: unknown, field = 'relativePath'): string {
  return normalizePluginWorkspacePath(value, field, true);
}

/**
 * Normalize a list folder the way the broker normalizes a grant
 * path: NFC, trimmed, backslashes to slashes, leading and
 * trailing slashes stripped, '.' means the root. Traversal and
 * .notegen segments are rejected, unlike the broker grant
 * normalizer, which only strips slashes: a folder is a path the
 * server will list, not a grant label.
 */
export function normalizePluginWorkspaceFolder(value: unknown, field = 'folder'): string {
  if (value === undefined || value === '') {
    return '';
  }
  if (typeof value !== 'string') {
    throw ApiError.validation('The workspace folder is not valid.', { field });
  }
  const normalized = value
    .normalize('NFC')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (normalized === '' || normalized === '.') {
    return '';
  }
  if (
    normalized.split('/').some((part) => part === '' || part === '.' || part === '..') ||
    normalized.split('/').some((part) => part.toLowerCase() === '.notegen')
  ) {
    throw ApiError.validation('The workspace folder is not valid.', { field });
  }
  return normalized;
}

function normalizeGrantPath(value: string): string {
  const normalized = value.normalize('NFC').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return normalized === '.' ? '' : normalized;
}

/**
 * The broker pathIsWithin rule (broker.ts): a workspace-file or
 * workspace-files grant matches only the exact path; any other
 * scope matches an empty grant (the whole workspace) or the
 * grant itself or anything under grant/.
 */
export function pathIsWithinGrant(target: string, grantedPath: string, scope: string): boolean {
  const targetPath = normalizeGrantPath(target);
  const grant = normalizeGrantPath(grantedPath);
  if (scope === 'workspace-file' || scope === 'workspace-files') {
    return Boolean(grant) && targetPath === grant;
  }
  if (grant === '') {
    return true;
  }
  return targetPath === grant || targetPath.startsWith(`${grant}/`);
}

// ---------------------------------------------------------------------------
// Control row, installed row, host-state permission checks.
// ---------------------------------------------------------------------------

interface ControlRow {
  phase: string;
  killSwitchActive: boolean;
}

async function readControl(db: Database): Promise<ControlRow | undefined> {
  try {
    const [control] = await db
      .select()
      .from(pluginControl)
      .where(eq(pluginControl.id, 1))
      .limit(1);
    return control;
  } catch {
    throw ApiError.serviceUnavailable('The plugin store is not available.');
  }
}

export function enforcePluginControl(control: ControlRow | undefined): void {
  if (control?.killSwitchActive === true) {
    throw pluginDisabledError();
  }
  if (!isPhaseAtLeastP2(control?.phase ?? 'off')) {
    throw pluginPhaseOffError();
  }
}

type PluginInstallRow = typeof pluginInstalls.$inferSelect;

async function requirePluginRow(
  db: Database,
  userId: string,
  pluginId: string,
): Promise<PluginInstallRow> {
  let row: PluginInstallRow | undefined;
  try {
    [row] = await db
      .select()
      .from(pluginInstalls)
      .where(
        and(eq(pluginInstalls.userId, userId), eq(pluginInstalls.pluginId, pluginId)),
      )
      .limit(1);
  } catch {
    throw ApiError.serviceUnavailable('The plugin store is not available.');
  }
  if (row === undefined) {
    throw ApiError.notFound('The plugin is not installed.');
  }
  return row;
}

function manifestScopeOf(
  pluginRow: PluginInstallRow,
  permission: PluginWorkspacePermission,
): string {
  const manifest = pluginRow.manifest;
  if (!isRecord(manifest)) {
    return 'workspace-folder';
  }
  const permissions = manifest['permissions'];
  if (!isRecord(permissions)) {
    return 'workspace-folder';
  }
  const declaration = permissions[permission];
  if (!isRecord(declaration)) {
    return 'workspace-folder';
  }
  const scope = declaration['scope'];
  return typeof scope === 'string' && scope !== '' ? scope : 'workspace-folder';
}

/**
 * The server-side permission check (desain E3 seksi 3.7 butir
 * 3): the host-state slice for the plugin must enable the plugin
 * for this workspace (workspace or all-workspaces), the named
 * permission must be granted, and every target path must sit
 * inside at least one grant path (an absent or empty paths list
 * covers the whole workspace). Any failure is 403 forbidden.
 * The manifest fingerprint is deliberately NOT checked here:
 * the broker already re-checks it client-side, and the server
 * has no fingerprint function for the stored manifest.
 */
export function assertPluginWorkspaceAccess(
  hostState: Record<string, unknown> | undefined,
  pluginRow: PluginInstallRow,
  pluginId: string,
  checks: PluginPermissionCheck[],
): void {
  const forbidden = (permission: PluginWorkspacePermission): ApiError =>
    new ApiError(403, 'forbidden', 'The plugin does not have permission for this workspace.', {
      details: { permission },
    });
  if (hostState === undefined) {
    throw forbidden(checks[0]?.permission ?? 'notes.read');
  }
  const slice = hostState[pluginId];
  if (!isRecord(slice)) {
    throw forbidden(checks[0]?.permission ?? 'notes.read');
  }
  const enablement = slice['enablement'];
  if (enablement !== 'workspace' && enablement !== 'all-workspaces') {
    throw forbidden(checks[0]?.permission ?? 'notes.read');
  }
  const permissions = slice['permissions'];
  if (!isRecord(permissions)) {
    throw forbidden(checks[0]?.permission ?? 'notes.read');
  }
  for (const check of checks) {
    const grant = permissions[check.permission];
    if (!isRecord(grant) || grant['granted'] !== true) {
      throw forbidden(check.permission);
    }
    const scope = manifestScopeOf(pluginRow, check.permission);
    const paths = grant['paths'];
    const grantedPaths =
      paths === undefined
        ? []
        : Array.isArray(paths)
          ? paths.filter((entry): entry is string => typeof entry === 'string')
          : null;
    if (grantedPaths === null) {
      throw forbidden(check.permission);
    }
    // No paths at all means the whole workspace (desain E3
    // seksi 3.7 butir 3c).
    if (grantedPaths.length === 0) {
      continue;
    }
    for (const target of check.paths) {
      const inside = grantedPaths.some((grantedPath) =>
        pathIsWithinGrant(target, grantedPath, scope),
      );
      if (!inside) {
        throw forbidden(check.permission);
      }
    }
  }
}

export interface PluginWorkspaceContext {
  pluginRow: PluginInstallRow;
  identity: WorkspaceIdentity;
  root: string;
}

/**
 * Steps 3-6 of the check order plus the server-derived root:
 * kill switch, phase p2, installed row, host-state permission,
 * then resolveWorkspaceRoot from the session identity. The
 * workspaceId argument is only the host-state lookup key; the
 * file root never comes from the client.
 */
export async function resolvePluginWorkspaceContext(
  deps: PluginWorkspaceRouteDeps,
  principal: SessionPrincipal,
  pluginId: string,
  workspaceId: string,
  checks: PluginPermissionCheck[],
): Promise<PluginWorkspaceContext> {
  const db = requireDb(deps.db);
  const control = await readControl(db);
  enforcePluginControl(control);
  const pluginRow = await requirePluginRow(db, principal.userId, pluginId);
  let hostRow;
  try {
    [hostRow] = await db
      .select()
      .from(pluginHostState)
      .where(
        and(
          eq(pluginHostState.userId, principal.userId),
          eq(pluginHostState.workspaceId, workspaceId),
        ),
      )
      .limit(1);
  } catch {
    throw ApiError.serviceUnavailable('The plugin store is not available.');
  }
  assertPluginWorkspaceAccess(
    hostRow === undefined ? undefined : (hostRow.state as Record<string, unknown>),
    pluginRow,
    pluginId,
    checks,
  );
  const { identity, root } = await resolveWorkspaceRoot(
    principal,
    deps.resolveIdentity,
    deps.workspaceRoot,
  );
  return { pluginRow, identity, root };
}

export async function recordPluginWorkspaceAudit(
  db: Database,
  request: FastifyRequest,
  userId: string,
  eventType: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    await db.insert(auditEvents).values({
      userId,
      actorUserId: userId,
      eventType,
      ip: request.ip ?? null,
      userAgent: userAgentOf(request),
      metadata,
    });
  } catch {
    // Best-effort: the file operation already happened, so a
    // failed audit write must not turn a success into a 503.
  }
}

// ---------------------------------------------------------------------------
// Request parsing (pluginId + workspaceId travel as query for GET,
// as body fields for mutations; workspaceRoot is accepted and
// ignored, never read as a path, never logged).
// ---------------------------------------------------------------------------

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

function parsePluginWorkspaceBody(
  request: FastifyRequest,
  allowed: readonly string[],
): Record<string, unknown> {
  const body = requireJsonObject(request.body);
  rejectUnknownFields(body, allowed);
  return body;
}

function parsePluginIdBody(body: Record<string, unknown>): string {
  return parseRequiredString(body['pluginId'], 'pluginId');
}

function parseWorkspaceIdBody(body: Record<string, unknown>): string {
  return parseRequiredString(
    body['workspaceId'],
    'workspaceId',
    PLUGIN_WORKSPACE_ID_MAX_CHARS,
  );
}

/**
 * expectedRevision travels as a server revision string (desain
 * E3 seksi 3.5 butir 6). A finite number is accepted too and
 * compared as its string form, for callers that still send the
 * old numeric shape; it can never match a hash revision, so it
 * only ever yields a 409, never a false pass.
 */
function parseExpectedRevision(body: Record<string, unknown>): string | undefined {
  const value = body['expectedRevision'];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'string' && value !== '') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  throw ApiError.validation('The expectedRevision is not valid.', {
    field: 'expectedRevision',
  });
}

function parseOptionalBoolean(body: Record<string, unknown>, field: string): boolean {
  const value = body[field];
  if (value === undefined) {
    return false;
  }
  if (typeof value !== 'boolean') {
    throw ApiError.validation(`The ${field} is not valid.`, { field });
  }
  return value;
}

function parseIdempotencyKey(body: Record<string, unknown>): string | undefined {
  const value = body['idempotencyKey'];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > PLUGIN_IDEMPOTENCY_KEY_MAX_CHARS) {
    throw ApiError.validation('The idempotencyKey is not valid.', {
      field: 'idempotencyKey',
    });
  }
  return value;
}

function parseListQuery(request: FastifyRequest): {
  folder: string;
  recursive: boolean;
  limit: number;
  cursor: string | undefined;
} {
  const query = queryRecord(request);
  const folder = normalizePluginWorkspaceFolder(query['folder']);
  const recursiveRaw = query['recursive'];
  let recursive = false;
  if (recursiveRaw !== undefined) {
    if (recursiveRaw === 'true') {
      recursive = true;
    } else if (recursiveRaw === 'false') {
      recursive = false;
    } else {
      throw ApiError.validation('The recursive query is not valid.', {
        field: 'recursive',
      });
    }
  }
  const limitRaw = query['limit'];
  let limit = PLUGIN_NOTE_LIST_DEFAULT_LIMIT;
  if (limitRaw !== undefined) {
    if (typeof limitRaw !== 'string' || !/^\d+$/.test(limitRaw)) {
      throw ApiError.validation('The limit query is not valid.', { field: 'limit' });
    }
    const parsed = Number(limitRaw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw ApiError.validation('The limit query is not valid.', { field: 'limit' });
    }
    limit = Math.min(parsed, PLUGIN_NOTE_LIST_MAX_LIMIT);
  }
  const cursorRaw = query['cursor'];
  let cursor: string | undefined;
  if (cursorRaw !== undefined) {
    if (typeof cursorRaw !== 'string' || cursorRaw.length > PLUGIN_NOTE_CURSOR_MAX_CHARS) {
      throw ApiError.validation('The cursor query is not valid.', { field: 'cursor' });
    }
    cursor = cursorRaw;
  }
  return { folder, recursive, limit, cursor };
}

function mapPathError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }
  if (error instanceof InvalidWorkspacePathError) {
    return ApiError.invalidPath();
  }
  if (error instanceof WorkspaceSymlinkError) {
    return new ApiError(400, 'symlink_not_allowed', 'Symlinks are not allowed.');
  }
  if (error instanceof WorkspaceRootUnavailableError) {
    return ApiError.serviceUnavailable('The workspace is not available.');
  }
  throw error;
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'not_found';
}

function epochMs(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export async function registerPluginWorkspaceNotesRoutes(
  app: FastifyInstance,
  deps: PluginWorkspaceRouteDeps,
): Promise<void> {
  // Rate-limit meter attach point (S3 integration): the D-4
  // meter preHandler slots into each preHandler array below,
  // after createPluginKillSwitchPreHandler, without touching
  // the handlers. The egress onSend hook counts the serialized
  // response bytes.
  const killSwitchPreHandler = createPluginKillSwitchPreHandler(deps.db);
  const meter = deps.meter;
  const meterPreHandler = meter === undefined ? [] : [meter.preHandler];
  const meterOnSend = meter === undefined ? {} : { onSend: [meter.onSend] };
  const writeService = new WorkspaceWriteService({
    ports: deps.ports ?? createV304aWritePorts(),
    workspaceRoot: deps.workspaceRoot,
    resolveIdentity: deps.resolveIdentity,
  });

  function readerFor(root: string, workspaceId: string): ReturnType<typeof createWorkspaceReader> {
    const readerDeps: WorkspaceReaderDeps = {
      workspaceRoot: root,
      workspaceKey: workspaceId,
    };
    return createWorkspaceReader(readerDeps);
  }

  async function noteIsFile(root: string, identity: WorkspaceIdentity, path: string): Promise<boolean> {
    const reader = readerFor(root, identity.workspaceId);
    try {
      const stat = await reader.stat(path);
      return stat.entry.isFile;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw error;
    }
  }

  // POST /api/plugins/workspace/notes/open-or-create
  app.post(
    PLUGIN_WORKSPACE_NOTES_OPEN_OR_CREATE_PATH,
    {
      config: { requiresAuth: true },
      bodyLimit: PLUGIN_NOTES_BODY_LIMIT_BYTES,
      preHandler: [killSwitchPreHandler, ...meterPreHandler],
      ...meterOnSend,
    },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const body = parsePluginWorkspaceBody(request, [
        'relativePath',
        'initialContent',
        'idempotencyKey',
        'workspaceId',
        'workspaceRoot',
        'pluginId',
      ]);
      const pluginId = parsePluginIdBody(body);
      const workspaceId = parseWorkspaceIdBody(body);
      const path = normalizePluginNotePath(body['relativePath']);
      const initialContent = body['initialContent'];
      if (typeof initialContent !== 'string') {
        throw ApiError.validation('The initialContent is required.', {
          field: 'initialContent',
        });
      }
      const idempotencyKey = parseIdempotencyKey(body);
      if (Buffer.byteLength(initialContent, 'utf8') > PLUGIN_NOTE_MAX_BYTES) {
        throw quotaExceededError({ path, size: Buffer.byteLength(initialContent, 'utf8') });
      }
      const db = requireDb(deps.db);
      try {
        const context = await resolvePluginWorkspaceContext(deps, principal, pluginId, workspaceId, [
          { permission: 'notes.create', paths: [path] },
          { permission: 'notes.open', paths: [path] },
        ]);
        // File-level idempotency: an existing file answers
        // opened-existing without writing, whatever the key or
        // the initial content says.
        if (await noteIsFile(context.root, context.identity, path)) {
          return successEnvelope({ status: 'opened-existing', path });
        }
        const guard: HeaderGuard = { kind: 'create-only' };
        try {
          await writeService.putFile({
            rawPath: path,
            guard,
            body: Buffer.from(initialContent, 'utf8'),
            idempotencyKey: undefined,
            principal,
            identity: context.identity,
          });
        } catch (error) {
          if (error instanceof ApiError && error.code === 'already_exists') {
            // A concurrent create won the race: the file now
            // exists, so this call is an opened-existing.
            if (await noteIsFile(context.root, context.identity, path)) {
              return successEnvelope({ status: 'opened-existing', path });
            }
          }
          throw error;
        }
        const metadata: Record<string, unknown> = { pluginId, path };
        if (idempotencyKey !== undefined) {
          metadata['idempotencyKey'] = idempotencyKey;
        }
        await recordPluginWorkspaceAudit(
          db,
          request,
          principal.userId,
          AUDIT_EVENT_TYPES.pluginNoteCreated,
          metadata,
        );
        return successEnvelope({ status: 'created', path });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  // GET /api/plugins/workspace/notes
  app.get(
    PLUGIN_WORKSPACE_NOTES_PATH,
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
      const path = normalizePluginNotePath(queryRecord(request)['relativePath']);
      const db = requireDb(deps.db);
      try {
        const context = await resolvePluginWorkspaceContext(deps, principal, pluginId, workspaceId, [
          { permission: 'notes.read', paths: [path] },
        ]);
        const reader = readerFor(context.root, context.identity.workspaceId);
        const result = await reader.readFile(path, undefined);
        if (result.text === null) {
          throw ApiError.serviceUnavailable('The plugin store is not available.');
        }
        if (result.size > PLUGIN_NOTE_MAX_BYTES) {
          throw quotaExceededError({ path, size: result.size });
        }
        const modifiedAt = result.modifiedAt.getTime();
        return successEnvelope({
          path,
          revision: result.revision,
          content: result.text,
          ...(Number.isFinite(modifiedAt) ? { modifiedAt } : {}),
        });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  // GET /api/plugins/workspace/notes/list
  app.get(
    PLUGIN_WORKSPACE_NOTES_LIST_PATH,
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
      const listQuery = parseListQuery(request);
      const db = requireDb(deps.db);
      try {
        const context = await resolvePluginWorkspaceContext(deps, principal, pluginId, workspaceId, [
          { permission: 'notes.list', paths: [listQuery.folder] },
        ]);
        const reader = readerFor(context.root, context.identity.workspaceId);
        // The reader validates the raw query string form of the
        // limit and of includeMetadata (parseLimit and
        // parseIncludeMetadata reject a number and a boolean), so
        // hand it the clamped values back as strings.
        const pagination = {
          cursor: listQuery.cursor,
          limit: String(listQuery.limit),
          includeMetadata: 'true',
        };
        const result = listQuery.recursive
          ? await reader.scan(listQuery.folder, pagination)
          : await reader.list(listQuery.folder, pagination);
        const entries = result.entries.map((entry) => ({
          path: entry.path,
          name: entry.name,
          size: entry.size ?? 0,
          ...(epochMs(entry.modifiedAt) !== undefined
            ? { modifiedAt: epochMs(entry.modifiedAt) as number }
            : {}),
        }));
        return successEnvelope({
          entries,
          truncated: result.hasMore,
          ...(result.nextCursor !== null ? { nextCursor: result.nextCursor } : {}),
        });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  // PUT /api/plugins/workspace/notes
  app.put(
    PLUGIN_WORKSPACE_NOTES_PATH,
    {
      config: { requiresAuth: true },
      bodyLimit: PLUGIN_NOTES_BODY_LIMIT_BYTES,
      preHandler: [killSwitchPreHandler, ...meterPreHandler],
      ...meterOnSend,
    },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      const body = parsePluginWorkspaceBody(request, [
        'relativePath',
        'content',
        'expectedRevision',
        'create',
        'workspaceId',
        'workspaceRoot',
        'pluginId',
      ]);
      const pluginId = parsePluginIdBody(body);
      const workspaceId = parseWorkspaceIdBody(body);
      const path = normalizePluginNotePath(body['relativePath']);
      const content = body['content'];
      if (typeof content !== 'string') {
        throw ApiError.validation('The content is required.', { field: 'content' });
      }
      const expectedRevision = parseExpectedRevision(body);
      const create = parseOptionalBoolean(body, 'create');
      if (Buffer.byteLength(content, 'utf8') > PLUGIN_NOTE_MAX_BYTES) {
        throw quotaExceededError({ path, size: Buffer.byteLength(content, 'utf8') });
      }
      const db = requireDb(deps.db);
      try {
        const context = await resolvePluginWorkspaceContext(deps, principal, pluginId, workspaceId, [
          { permission: 'notes.write', paths: [path] },
        ]);
        let guard: HeaderGuard;
        if (expectedRevision !== undefined) {
          // A match guard: putFile answers 404 when the file is
          // missing and 412 on a stale revision; the 412 is
          // remapped to the 409 this endpoint owes (amended K-03:
          // the status is fixed per endpoint).
          guard = { kind: 'match', revision: expectedRevision };
        } else {
          if (!create && !(await noteIsFile(context.root, context.identity, path))) {
            throw ApiError.notFound('The note was not found.');
          }
          // No guard was sent: an unguarded overwrite (or a
          // create when create is true).
          guard = { kind: 'force' };
        }
        let outcome;
        try {
          outcome = await writeService.putFile({
            rawPath: path,
            guard,
            body: Buffer.from(content, 'utf8'),
            idempotencyKey: undefined,
            principal,
            identity: context.identity,
          });
        } catch (error) {
          if (
            error instanceof ApiError &&
            error.code === 'revision_conflict' &&
            error.statusCode === 412
          ) {
            throw ApiError.revisionConflict(error.details, { status: 409 }, error.message);
          }
          throw error;
        }
        await recordPluginWorkspaceAudit(
          db,
          request,
          principal.userId,
          AUDIT_EVENT_TYPES.pluginNoteWritten,
          { pluginId, path },
        );
        return successEnvelope({
          path: outcome.data.path,
          revision: outcome.data.revision,
          created: outcome.data.created,
        });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  // DELETE /api/plugins/workspace/notes
  app.delete(
    PLUGIN_WORKSPACE_NOTES_PATH,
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
      const body = parsePluginWorkspaceBody(request, [
        'relativePath',
        'expectedRevision',
        'workspaceId',
        'workspaceRoot',
        'pluginId',
      ]);
      const pluginId = parsePluginIdBody(body);
      const workspaceId = parseWorkspaceIdBody(body);
      const path = normalizePluginNotePath(body['relativePath']);
      const expectedRevision = parseExpectedRevision(body);
      const db = requireDb(deps.db);
      try {
        const context = await resolvePluginWorkspaceContext(deps, principal, pluginId, workspaceId, [
          { permission: 'notes.delete', paths: [path] },
        ]);
        const reader = readerFor(context.root, context.identity.workspaceId);
        if (expectedRevision !== undefined) {
          const read = await reader.readFile(path, undefined);
          if (read.text === null) {
            throw ApiError.serviceUnavailable('The plugin store is not available.');
          }
          if (read.revision !== expectedRevision) {
            throw ApiError.revisionConflict(
              { path, serverRevision: read.revision },
              { status: 409 },
              'The note has changed since it was last read.',
            );
          }
        }
        let fsPath: string;
        try {
          const validated = validateWorkspacePath(path, {});
          fsPath = await assertNoSymlinkComponents(context.root, validated);
        } catch (error) {
          throw mapPathError(error);
        }
        let stats;
        try {
          stats = await lstat(fsPath);
        } catch (error) {
          if (typeof error === 'object' && error !== null && 'code' in error) {
            const code = (error as { code?: unknown }).code;
            if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG') {
              throw ApiError.notFound('The note was not found.');
            }
          }
          throw error;
        }
        if (stats.isSymbolicLink()) {
          throw new ApiError(400, 'symlink_not_allowed', 'Symlinks are not allowed.');
        }
        if (!stats.isFile()) {
          throw ApiError.notFound('The note was not found.');
        }
        await unlink(fsPath);
        await recordPluginWorkspaceAudit(
          db,
          request,
          principal.userId,
          AUDIT_EVENT_TYPES.pluginNoteDeleted,
          { pluginId, path, expectedRevision: expectedRevision ?? null },
        );
        return successEnvelope({ path, deleted: true });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );

  // POST /api/plugins/workspace/notes/move
  app.post(
    PLUGIN_WORKSPACE_NOTES_MOVE_PATH,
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
      const body = parsePluginWorkspaceBody(request, [
        'from',
        'to',
        'workspaceId',
        'workspaceRoot',
        'pluginId',
      ]);
      const pluginId = parsePluginIdBody(body);
      const workspaceId = parseWorkspaceIdBody(body);
      const from = normalizePluginNotePath(body['from'], 'from');
      const to = normalizePluginNotePath(body['to'], 'to');
      const db = requireDb(deps.db);
      try {
        const context = await resolvePluginWorkspaceContext(deps, principal, pluginId, workspaceId, [
          { permission: 'notes.move', paths: [from, to] },
        ]);
        // from === to is a no-op without a write (broker
        // precedent): 200, no audit, no filesystem touch.
        if (from === to) {
          return successEnvelope({ from, to });
        }
        if (!(await noteIsFile(context.root, context.identity, from))) {
          throw ApiError.notFound('The source note was not found.');
        }
        let fromFs: string;
        let toFs: string;
        try {
          fromFs = await assertNoSymlinkComponents(
            context.root,
            validateWorkspacePath(from, {}),
          );
          toFs = await assertNoSymlinkComponents(context.root, validateWorkspacePath(to, {}));
          await mkdir(dirname(toFs), { recursive: true });
        } catch (error) {
          throw mapPathError(error);
        }
        // Link-then-unlink instead of rename: link fails with
        // EEXIST when the target already exists, so a move can
        // never silently overwrite the destination.
        try {
          await link(fromFs, toFs);
        } catch (error) {
          if (typeof error === 'object' && error !== null && 'code' in error) {
            const code = (error as { code?: unknown }).code;
            if (code === 'EEXIST') {
              throw ApiError.alreadyExists('The destination note already exists.');
            }
            if (code === 'ENOENT') {
              throw ApiError.notFound('The source note was not found.');
            }
          }
          throw error;
        }
        try {
          await unlink(fromFs);
        } catch {
          await unlink(toFs).catch(() => undefined);
          throw ApiError.serviceUnavailable('The plugin store is not available.');
        }
        await recordPluginWorkspaceAudit(
          db,
          request,
          principal.userId,
          AUDIT_EVENT_TYPES.pluginNoteMoved,
          { pluginId, from, to },
        );
        return successEnvelope({ from, to });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        throw ApiError.serviceUnavailable('The plugin store is not available.');
      }
    },
  );
}
