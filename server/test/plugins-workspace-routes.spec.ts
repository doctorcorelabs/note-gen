// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Route tests for the E3 workspace plugin API (desain E3 seksi
// 3.5, 3.6, and 3.7, draf AD-1217): six notes routes (rank 165)
// and three attachments routes including preview-chunk (rank
// 166). Notes round-trip with file-level open-or-create
// idempotency and string revision guards; attachments round-trip
// with the 1 MiB cap and 409 on duplicates; preview-chunk
// returns the remaining bytes with 200 when the length runs
// past the end of the file and 400 when the offset is outside
// it. The server permission check (enablement, granted, grant
// path) is enforced before any file access; workspaceRoot from
// the client is ignored; the root always comes from the session
// identity.
//
// Database tests run only when PLUGINS_WORKSPACE_DATABASE_URL
// is set; they seed one user, one workspace, one plugin with
// full grants, and restricted host-state rows, and exercise the
// routes through a standalone Fastify app with the frozen auth
// hooks (the plugins-package-entry-routes.spec.ts pattern) over
// a disposable temp workspace root. Example:
//   PLUGINS_WORKSPACE_DATABASE_URL=<redacted>
//
// The suite is order-sensitive by design: the kill switch and
// the phase are global, so the flip tests run last and restore
// phase p2 with the switch off at the end.

import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import Fastify, { LogController, type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import {
  defaultVerifyOrigin,
  readCsrfTokenHeader,
  registerAuthHooks,
  type SessionPrincipal,
  type VerifySessionFn,
} from '../src/middleware/auth-hook.js';
import { registerErrorHandling } from '../src/plugins/error-handler.js';
import { registerRequestId, requestIdFromHeaders } from '../src/plugins/request-id.js';
import {
  auditEvents,
  createDb,
  pluginControl,
  pluginHostState,
  pluginInstalls,
  users,
  workspaceMembers,
  workspaces,
  type Database,
} from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { createDrizzleWorkspaceIdentityResolver } from '../src/services/workspace/reconcile-index-pg.js';
import {
  PLUGIN_WORKSPACE_NOTES_LIST_PATH,
  PLUGIN_WORKSPACE_NOTES_MOVE_PATH,
  PLUGIN_WORKSPACE_NOTES_OPEN_OR_CREATE_PATH,
  PLUGIN_WORKSPACE_NOTES_PATH,
  assertPluginWorkspaceAccess,
  normalizePluginNotePath,
  normalizePluginWorkspaceFolder,
  normalizePluginWorkspacePath,
  pathIsWithinGrant,
  registerPluginWorkspaceNotesRoutes,
} from '../src/routes/plugins-workspace-notes.js';
import {
  PLUGIN_WORKSPACE_ATTACHMENTS_PATH,
  PLUGIN_WORKSPACE_PREVIEW_CHUNK_PATH,
  decodeAttachmentBase64,
  normalizePluginAttachmentPath,
  parsePreviewChunkQuery,
  registerPluginWorkspaceAttachmentsRoutes,
} from '../src/routes/plugins-workspace-attachments.js';
import { createReadPluginWorkspaceNoteHandler } from '../../src/lib/platform/invoke/plugin-read-workspace-note-handler.js';
import { createWritePluginWorkspaceNoteHandler } from '../../src/lib/platform/invoke/plugin-write-workspace-note-handler.js';
import { createReadPluginPreviewChunkHandler } from '../../src/lib/platform/invoke/plugin-read-preview-chunk-handler.js';
import { createCreatePluginAttachmentHandler } from '../../src/lib/platform/invoke/plugin-create-attachment-handler.js';
import type { InvokeHandlerContext } from '../../src/lib/platform/invoke/handlers.js';

const TEST_DATABASE_URL = process.env['PLUGINS_WORKSPACE_DATABASE_URL'];
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEST_ORIGIN = 'https://app.example.invalid';
const PLUGIN_ID = 'ws-plugin';
const DISABLED_PLUGIN_ID = 'ws-disabled';
const VERSION = '1.0.0';
const CONTENT_HASH = 'a'.repeat(64);
const ENTRY_SOURCE = "export function hello() { return 'hello'; }";
const WS_OPAQUE_FULL = 'ws-opaque-1';
const WS_OPAQUE_DOCS = 'ws-opaque-2';
const WS_OPAQUE_READ_ONLY = 'ws-opaque-3';

let adminId = '';
let userId = '';
let userBId = '';
let workspaceId = '';
let workspaceBId = '';
let tmpParent = '';
let db: Database;
let closeDb: () => Promise<void>;
let app: FastifyInstance | undefined;

const ADMIN_PRINCIPAL: SessionPrincipal = { userId: '', role: 'admin', sessionId: 'admin-session' };
const USER_PRINCIPAL: SessionPrincipal = { userId: '', role: 'user', sessionId: 'good-session' };
const USER_B_PRINCIPAL: SessionPrincipal = { userId: '', role: 'user', sessionId: 'second-session' };

const verifySession: VerifySessionFn = async ({ sessionId }) => {
  if (sessionId === 'admin-session') return { ...ADMIN_PRINCIPAL, userId: adminId };
  if (sessionId === 'good-session') return { ...USER_PRINCIPAL, userId: userId };
  if (sessionId === 'second-session') return { ...USER_B_PRINCIPAL, userId: userBId };
  return null;
};

async function ensureDatabaseExists(databaseUrl: string): Promise<void> {
  const parsed = new URL(databaseUrl);
  const dbName = parsed.pathname.replace(/^\//, '');
  if (!DB_NAME_PATTERN.test(dbName)) {
    throw new Error('Test database name must be a plain identifier.');
  }
  const maintenance = new URL(databaseUrl);
  maintenance.pathname = '/postgres';
  const admin = new Pool({ connectionString: maintenance.toString(), max: 1 });
  try {
    const found = await admin.query('select 1 as one from pg_database where datname = $1', [dbName]);
    if (found.rows.length === 0) {
      await admin.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await admin.end();
  }
}

async function setup(
  dbHandle: Database | null,
  parentRoot: string,
): Promise<FastifyInstance> {
  const instance = Fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: (request) => requestIdFromHeaders(request.headers),
  });
  registerRequestId(instance);
  registerErrorHandling(instance, { version: 'test' });
  registerAuthHooks(instance, {
    verifySession,
    verifyCsrf: async (request) => readCsrfTokenHeader(request) === 'good-csrf',
    verifyOrigin: defaultVerifyOrigin,
    canonicalOrigin: TEST_ORIGIN,
  });
  const resolveIdentity =
    dbHandle === null ? undefined : createDrizzleWorkspaceIdentityResolver(dbHandle);
  await registerPluginWorkspaceNotesRoutes(instance, {
    db: dbHandle,
    resolveIdentity,
    workspaceRoot: parentRoot,
  });
  await registerPluginWorkspaceAttachmentsRoutes(instance, {
    db: dbHandle,
    resolveIdentity,
    workspaceRoot: parentRoot,
  });
  await instance.ready();
  app = instance;
  return instance;
}

function authHeaders(sessionId: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    cookie: `notegen_session=${sessionId}`,
    origin: TEST_ORIGIN,
    'x-csrf-token': 'good-csrf',
    'content-type': 'application/json',
    ...extra,
  };
}

function errorOf(response: LightMyRequestResponse): { code: string; details: Record<string, unknown> } {
  const body = response.json() as { ok: boolean; error: { code: string; details: Record<string, unknown> } };
  expect(body.ok).toBe(false);
  return body.error;
}

function dataOf<T>(response: LightMyRequestResponse): T {
  const body = response.json() as { ok: boolean; data: T };
  expect(body.ok).toBe(true);
  return body.data;
}

function jsonResponse(status: number, responseBody: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => responseBody,
  } as Response;
}

function invokeContext(
  command: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  query: Record<string, string> = {},
  body: unknown = undefined,
): InvokeHandlerContext {
  return {
    route: { command, method, path, group: 'plugins', phase: '3b' },
    args: {},
    request: { method, path, query, body },
  };
}

// Unit: path normalization (no database).
describe('plugin workspace path normalization', () => {
  it('accepts a plain nested markdown path', () => {
    expect(normalizePluginNotePath('notes/hello.md')).toBe('notes/hello.md');
  });

  it('converts backslashes and keeps the normalized path', () => {
    expect(normalizePluginNotePath('notes\\hello.md')).toBe('notes/hello.md');
  });

  it('rejects traversal, leading slash, drive, empty segments, .notegen, and non-md', () => {
    for (const bad of [
      '../x.md',
      'notes/../x.md',
      '/x.md',
      'C:/x.md',
      'notes//x.md',
      'notes/./x.md',
      '.notegen/x.md',
      'notes/.notegen/x.md',
      'x.txt',
      'x.md ',
    ]) {
      // 'x.md ' trims to 'x.md' and is accepted; assert the rest throw.
      if (bad === 'x.md ') {
        expect(normalizePluginNotePath(bad)).toBe('x.md');
        continue;
      }
      expect(() => normalizePluginNotePath(bad)).toThrow();
    }
  });

  it('rejects a non-string path', () => {
    expect(() => normalizePluginNotePath(undefined)).toThrow();
    expect(() => normalizePluginNotePath(42)).toThrow();
  });

  it('accepts a non-markdown path when markdown is not required', () => {
    expect(normalizePluginWorkspacePath('docs/file.txt', 'relativePath', false)).toBe(
      'docs/file.txt',
    );
  });

  it('normalizes list folders like grant paths', () => {
    expect(normalizePluginWorkspaceFolder('')).toBe('');
    expect(normalizePluginWorkspaceFolder(undefined)).toBe('');
    expect(normalizePluginWorkspaceFolder('/docs/')).toBe('docs');
    expect(normalizePluginWorkspaceFolder('.')).toBe('');
    expect(() => normalizePluginWorkspaceFolder('../docs')).toThrow();
    expect(() => normalizePluginWorkspaceFolder('.notegen')).toThrow();
  });
});

// Unit: attachment paths and base64 (no database).
describe('plugin attachment paths and base64', () => {
  it('accepts every allowed extension case-insensitively', () => {
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'txt', 'csv']) {
      expect(normalizePluginAttachmentPath(`img/a.${ext}`)).toBe(`img/a.${ext}`);
    }
    expect(normalizePluginAttachmentPath('img/A.PNG')).toBe('img/A.PNG');
  });

  it('rejects other extensions, markdown, and traversal', () => {
    for (const bad of ['a.exe', 'a.md', 'a.js', 'a', '../a.png', '.notegen/a.png']) {
      expect(() => normalizePluginAttachmentPath(bad)).toThrow();
    }
  });

  it('decodes strict base64 and rejects lenient input', () => {
    const bytes = Buffer.from('hello attachment', 'utf8');
    expect(decodeAttachmentBase64(bytes.toString('base64')).equals(bytes)).toBe(true);
    expect(decodeAttachmentBase64('').length).toBe(0);
    expect(() => decodeAttachmentBase64('aGVsbG8!')).toThrow();
    expect(() => decodeAttachmentBase64('aGVsbG8')).toThrow();
    expect(() => decodeAttachmentBase64(42)).toThrow();
  });
});

// Unit: grant prefix rule (no database).
describe('pathIsWithinGrant', () => {
  it('treats an empty grant as the whole workspace', () => {
    expect(pathIsWithinGrant('a/b.md', '', 'workspace-folder')).toBe(true);
    expect(pathIsWithinGrant('', '', 'workspace-folder')).toBe(true);
  });

  it('matches the grant itself and anything under grant/ for folder scope', () => {
    expect(pathIsWithinGrant('docs', 'docs', 'workspace-folder')).toBe(true);
    expect(pathIsWithinGrant('docs/a.md', 'docs', 'workspace-folder')).toBe(true);
    expect(pathIsWithinGrant('docs2/a.md', 'docs', 'workspace-folder')).toBe(false);
    expect(pathIsWithinGrant('other/a.md', 'docs', 'workspace-folder')).toBe(false);
  });

  it('demands an exact match for file scope', () => {
    expect(pathIsWithinGrant('docs/a.md', 'docs/a.md', 'workspace-file')).toBe(true);
    expect(pathIsWithinGrant('docs/a.md', 'docs', 'workspace-file')).toBe(false);
    expect(pathIsWithinGrant('docs', 'docs/a.md', 'workspace-file')).toBe(false);
  });
});

// Unit: preview-chunk query parsing (no database).
describe('parsePreviewChunkQuery', () => {
  function fakeRequest(query: Record<string, unknown>): Parameters<
    typeof parsePreviewChunkQuery
  >[0] {
    return { query } as unknown as Parameters<typeof parsePreviewChunkQuery>[0];
  }

  it('parses a valid range', () => {
    expect(
      parsePreviewChunkQuery(fakeRequest({ relativePath: 'a.pdf', offset: '4', length: '8' })),
    ).toEqual({ relativePath: 'a.pdf', offset: 4, length: 8 });
  });

  it('rejects a missing or out-of-range offset or length', () => {
    for (const query of [
      { relativePath: 'a.pdf', offset: '4' },
      { relativePath: 'a.pdf', length: '8' },
      { relativePath: 'a.pdf', offset: '-1', length: '8' },
      { relativePath: 'a.pdf', offset: '1.5', length: '8' },
      { relativePath: 'a.pdf', offset: '0', length: '0' },
      { relativePath: 'a.pdf', offset: '0', length: '1048577' },
      { relativePath: 'a.pdf', offset: '0', length: 'x' },
    ]) {
      expect(() => parsePreviewChunkQuery(fakeRequest(query))).toThrow();
    }
  });

  it('accepts a path without a .md suffix but rejects traversal', () => {
    expect(
      parsePreviewChunkQuery(fakeRequest({ relativePath: 'a.png', offset: '0', length: '1' }))
        .relativePath,
    ).toBe('a.png');
    expect(() =>
      parsePreviewChunkQuery(fakeRequest({ relativePath: '../a.png', offset: '0', length: '1' })),
    ).toThrow();
  });
});

// Unit: server permission check (no database).
describe('assertPluginWorkspaceAccess', () => {
  const pluginRow = {
    manifest: {
      permissions: {
        'notes.read': { scope: 'workspace-folder' },
        'notes.write': { scope: 'workspace-folder' },
      },
    },
  } as unknown as Parameters<typeof assertPluginWorkspaceAccess>[1];

  function slice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      [PLUGIN_ID]: {
        enablement: 'workspace',
        permissions: {
          'notes.read': { granted: true, manifestFingerprint: 'fp', paths: [''] },
          'notes.write': { granted: true, manifestFingerprint: 'fp', paths: ['docs'] },
        },
        ...overrides,
      },
    };
  }

  it('allows a granted permission inside the grant path', () => {
    expect(() =>
      assertPluginWorkspaceAccess(slice(), pluginRow, PLUGIN_ID, [
        { permission: 'notes.read', paths: ['a/b.md'] },
        { permission: 'notes.write', paths: ['docs/a.md'] },
      ]),
    ).not.toThrow();
  });

  it('allows any path when the grant paths list is empty', () => {
    const state = slice();
    const entry = state[PLUGIN_ID] as Record<string, unknown>;
    const permissions = entry['permissions'] as Record<string, unknown>;
    permissions['notes.write'] = { granted: true, manifestFingerprint: 'fp', paths: [] };
    expect(() =>
      assertPluginWorkspaceAccess(state, pluginRow, PLUGIN_ID, [
        { permission: 'notes.write', paths: ['anywhere/a.md'] },
      ]),
    ).not.toThrow();
  });

  it('forbids a disabled plugin, a missing grant, and a path outside the grant', () => {
    expect(() =>
      assertPluginWorkspaceAccess(
        slice({ enablement: 'disabled' }),
        pluginRow,
        PLUGIN_ID,
        [{ permission: 'notes.read', paths: ['a.md'] }],
      ),
    ).toThrow();
    expect(() =>
      assertPluginWorkspaceAccess(slice(), pluginRow, PLUGIN_ID, [
        { permission: 'notes.delete', paths: ['a.md'] },
      ]),
    ).toThrow();
    expect(() =>
      assertPluginWorkspaceAccess(slice(), pluginRow, PLUGIN_ID, [
        { permission: 'notes.write', paths: ['other/a.md'] },
      ]),
    ).toThrow();
    expect(() =>
      assertPluginWorkspaceAccess(undefined, pluginRow, PLUGIN_ID, [
        { permission: 'notes.read', paths: ['a.md'] },
      ]),
    ).toThrow();
  });
});

// Unit: invoke handlers (no database, stub fetch).
describe('plugin workspace invoke handlers', () => {
  it('returns the note snapshot for the read handler', async () => {
    const fetchImpl = async () =>
      jsonResponse(200, {
        ok: true,
        data: { path: 'a.md', revision: 'sha256:x', content: 'hi' },
      });
    const handler = createReadPluginWorkspaceNoteHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => 'tok-123',
    });
    const result = await handler(
      invokeContext(
        'plugin_read_workspace_note',
        'GET',
        '/api/plugins/workspace/notes',
        { pluginId: PLUGIN_ID, workspaceId: WS_OPAQUE_FULL, relativePath: 'a.md' },
      ),
    );
    expect(result).toEqual({ path: 'a.md', revision: 'sha256:x', content: 'hi' });
  });

  it('returns the write result for the write handler', async () => {
    const fetchImpl = async () =>
      jsonResponse(200, { ok: true, data: { path: 'a.md', revision: 'sha256:y', created: false } });
    const handler = createWritePluginWorkspaceNoteHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await handler(
      invokeContext('plugin_write_workspace_note', 'PUT', '/api/plugins/workspace/notes', {}, {
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'a.md',
        content: 'hi',
      }),
    );
    expect(result).toEqual({ path: 'a.md', revision: 'sha256:y', created: false });
  });

  it('returns the chunk base64 for the preview-chunk handler', async () => {
    const base64 = Buffer.from('4567', 'utf8').toString('base64');
    const fetchImpl = async () => jsonResponse(200, { ok: true, data: { base64 } });
    const handler = createReadPluginPreviewChunkHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await handler(
      invokeContext(
        'plugin_read_preview_chunk',
        'GET',
        '/api/plugins/workspace/notes/preview-chunk',
        { pluginId: PLUGIN_ID, workspaceId: WS_OPAQUE_FULL, relativePath: 'a.txt', offset: '4', length: '4' },
      ),
    );
    expect(result).toBe(base64);
  });

  it('propagates the server envelope code for the create-attachment handler', async () => {
    const fetchImpl = async () =>
      jsonResponse(409, {
        ok: false,
        error: { code: 'already_exists', message: 'The attachment already exists.' },
      });
    const handler = createCreatePluginAttachmentHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(
      handler(
        invokeContext('plugin_create_attachment', 'POST', '/api/plugins/workspace/attachments', {}, {
          pluginId: PLUGIN_ID,
          workspaceId: WS_OPAQUE_FULL,
          relativePath: 'a.png',
          base64: 'aGk=',
        }),
      ),
    ).rejects.toThrow('already_exists');
  });
});

// No-database wiring checks: these run always, without a
// database. They prove the routes are registered, the auth hook
// runs before the kill-switch preHandler (401 without a
// session), and the routes fail closed with 503
// service_unavailable when no database is configured.
describe('plugin workspace routes without a database', () => {
  let noDbApp: FastifyInstance | undefined;
  let noDbParent = '';

  beforeAll(async () => {
    noDbParent = await mkdtemp(join(tmpdir(), 'plugin-ws-nodb-'));
    noDbApp = await setup(null, noDbParent);
  });

  afterAll(async () => {
    if (noDbApp !== undefined) {
      await noDbApp.close();
      noDbApp = undefined;
    }
    app = undefined;
    await rm(noDbParent, { recursive: true, force: true });
  });

  it('answers 401 without a session on notes read', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: `${PLUGIN_WORKSPACE_NOTES_PATH}?pluginId=${PLUGIN_ID}&workspaceId=${WS_OPAQUE_FULL}&relativePath=a.md`,
    });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });

  it('answers 503 service_unavailable with a session and no database on notes read', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: `${PLUGIN_WORKSPACE_NOTES_PATH}?pluginId=${PLUGIN_ID}&workspaceId=${WS_OPAQUE_FULL}&relativePath=a.md`,
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });

  it('answers 503 service_unavailable with a session and no database on attachments read', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: `${PLUGIN_WORKSPACE_ATTACHMENTS_PATH}?pluginId=${PLUGIN_ID}&workspaceId=${WS_OPAQUE_FULL}&relativePath=a.png`,
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });
});

// Live-DB tests (E3 seksi 3.5, 3.6, 3.7).
describe.skipIf(TEST_DATABASE_URL === undefined)('plugin workspace routes (E3)', () => {
  function notesUrl(query: Record<string, string>): string {
    return `${PLUGIN_WORKSPACE_NOTES_PATH}?${new URLSearchParams(query).toString()}`;
  }

  function attachmentsUrl(query: Record<string, string>): string {
    return `${PLUGIN_WORKSPACE_ATTACHMENTS_PATH}?${new URLSearchParams(query).toString()}`;
  }

  function previewUrl(query: Record<string, string>): string {
    return `${PLUGIN_WORKSPACE_PREVIEW_CHUNK_PATH}?${new URLSearchParams(query).toString()}`;
  }

  function noteBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { pluginId: PLUGIN_ID, workspaceId: WS_OPAQUE_FULL, ...overrides };
  }

  async function createNote(
    relativePath: string,
    content: string,
    overrides: Record<string, unknown> = {},
  ): Promise<{ status: string; revision?: string }> {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_NOTES_OPEN_OR_CREATE_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath,
        initialContent: content,
        idempotencyKey: `create-${relativePath.replaceAll('/', '-')}-${Date.now()}`,
        ...overrides,
      }),
    });
    if (res.statusCode !== 200) {
      throw new Error(
        `open-or-create ${relativePath} failed: ${res.statusCode} ${res.body}`,
      );
    }
    return dataOf<{ status: string; path: string }>(res) as unknown as { status: string };
  }

  async function readNote(
    relativePath: string,
    workspace = WS_OPAQUE_FULL,
  ): Promise<{ path: string; revision: string; content: string }> {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: notesUrl({ pluginId: PLUGIN_ID, workspaceId: workspace, relativePath }),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(200);
    return dataOf<{ path: string; revision: string; content: string }>(res);
  }

  async function auditCount(eventType: string, pluginId: string): Promise<number> {
    const rows = await db
      .select({ metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(eq(auditEvents.eventType, eventType));
    return rows.filter(
      (row) => (row.metadata as Record<string, unknown> | null)?.['pluginId'] === pluginId,
    ).length;
  }

  function expectedRoot(): string {
    return join(tmpParent, userId, workspaceId);
  }

  beforeAll(async () => {
    const url = TEST_DATABASE_URL as string;
    tmpParent = await mkdtemp(join(tmpdir(), 'plugin-ws-'));
    await ensureDatabaseExists(url);
    await runMigrations({ databaseUrl: url });
    const handle = createDb(url, { max: 5 });
    db = handle.db;
    closeDb = handle.close;
    const stamp = Date.now();
    const [admin] = await db
      .insert(users)
      .values({ email: `ws-admin-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    const [user] = await db
      .insert(users)
      .values({ email: `ws-user-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    const [userB] = await db
      .insert(users)
      .values({ email: `ws-userb-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    adminId = admin.id;
    userId = user.id;
    userBId = userB.id;
    const [ws] = await db
      .insert(workspaces)
      .values({ name: 'Plugin Workspace', ownerUserId: userId })
      .returning({ id: workspaces.id });
    const [wsB] = await db
      .insert(workspaces)
      .values({ name: 'Second Workspace', ownerUserId: userBId })
      .returning({ id: workspaces.id });
    workspaceId = ws.id;
    workspaceBId = wsB.id;
    await db.insert(workspaceMembers).values([
      { workspaceId, userId, role: 'owner' },
      { workspaceId: workspaceBId, userId: userBId, role: 'owner' },
    ]);
    const permissions: Record<string, unknown> = {
      'notes.read': { scope: 'workspace-folder' },
      'notes.list': { scope: 'workspace-folder' },
      'notes.write': { scope: 'workspace-folder' },
      'notes.delete': { scope: 'workspace-folder' },
      'notes.move': { scope: 'workspace-folder' },
      'notes.create': { scope: 'workspace-folder' },
      'notes.open': { scope: 'workspace-folder' },
      'attachments.read': { scope: 'workspace-folder' },
      'attachments.create': { scope: 'workspace-folder' },
    };
    const granted: Record<string, unknown> = {};
    for (const permission of Object.keys(permissions)) {
      granted[permission] = { granted: true, manifestFingerprint: 'fp', paths: [''] };
    }
    const fullHostState: Record<string, unknown> = {
      [PLUGIN_ID]: {
        enablement: 'workspace',
        permissions: granted,
        manifestFingerprint: 'fp',
        paths: [''],
      },
      [DISABLED_PLUGIN_ID]: { enablement: 'disabled', permissions: {} },
    };
    await db.insert(pluginInstalls).values({
      userId,
      pluginId: PLUGIN_ID,
      version: VERSION,
      contentHash: CONTENT_HASH,
      source: 'local',
      entrySource: ENTRY_SOURCE,
      manifest: {
        manifestVersion: 1,
        id: PLUGIN_ID,
        name: 'Workspace Plugin',
        version: VERSION,
        entry: 'index.js',
        platforms: ['web'],
        permissions,
      },
    });
    await db.insert(pluginInstalls).values({
      userId,
      pluginId: DISABLED_PLUGIN_ID,
      version: VERSION,
      contentHash: CONTENT_HASH,
      source: 'local',
      entrySource: ENTRY_SOURCE,
      manifest: {
        manifestVersion: 1,
        id: DISABLED_PLUGIN_ID,
        name: 'Disabled Plugin',
        version: VERSION,
        entry: 'index.js',
        platforms: ['web'],
        permissions,
      },
    });
    const docsGranted: Record<string, unknown> = {};
    for (const permission of Object.keys(permissions)) {
      docsGranted[permission] = { granted: true, manifestFingerprint: 'fp', paths: ['docs'] };
    }
    await db.insert(pluginHostState).values([
      { userId, workspaceId: WS_OPAQUE_FULL, state: fullHostState },
      {
        userId,
        workspaceId: WS_OPAQUE_DOCS,
        state: {
          [PLUGIN_ID]: {
            enablement: 'workspace',
            permissions: docsGranted,
            manifestFingerprint: 'fp',
            paths: ['docs'],
          },
        },
      },
      {
        userId,
        workspaceId: WS_OPAQUE_READ_ONLY,
        state: {
          [PLUGIN_ID]: {
            enablement: 'workspace',
            permissions: {
              'notes.read': { granted: true, manifestFingerprint: 'fp', paths: [''] },
            },
            manifestFingerprint: 'fp',
            paths: [''],
          },
        },
      },
    ]);
    await db
      .insert(pluginControl)
      .values({ id: 1, phase: 'p2', killSwitchActive: false })
      .onConflictDoNothing();
    await db
      .update(pluginControl)
      .set({ phase: 'p2', killSwitchActive: false })
      .where(eq(pluginControl.id, 1));
    await setup(db, tmpParent);
  }, 120_000);

  afterAll(async () => {
    if (app !== undefined) {
      await app.close();
      app = undefined;
    }
    await closeDb();
    await rm(tmpParent, { recursive: true, force: true });
  });

  it('notes round-trip: open-or-create, read, write with revision, move, delete', async () => {
    const instance = app as FastifyInstance;
    const created = await createNote('notes/roundtrip.md', 'hello');
    expect(created.status).toBe('created');
    const read = await readNote('notes/roundtrip.md');
    expect(read.content).toBe('hello');
    expect(typeof read.revision).toBe('string');
    expect(read.revision.length).toBeGreaterThan(0);

    // Stale revision is a 409 and the file is untouched.
    const stale = await instance.inject({
      method: 'PUT',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath: 'notes/roundtrip.md',
        content: 'stale write',
        expectedRevision: 'sha256:stale',
      }),
    });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale).code).toBe('revision_conflict');
    expect((await readNote('notes/roundtrip.md')).content).toBe('hello');

    const written = await instance.inject({
      method: 'PUT',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath: 'notes/roundtrip.md',
        content: 'hello v2',
        expectedRevision: read.revision,
      }),
    });
    expect(written.statusCode).toBe(200);
    const writtenData = dataOf<{ path: string; revision: string; created: boolean }>(written);
    expect(writtenData.created).toBe(false);
    expect(writtenData.revision).not.toBe(read.revision);
    expect((await readNote('notes/roundtrip.md')).content).toBe('hello v2');
    expect(await auditCount('plugin_note_written', PLUGIN_ID)).toBeGreaterThanOrEqual(1);

    const moved = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_NOTES_MOVE_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        from: 'notes/roundtrip.md',
        to: 'notes/moved.md',
      }),
    });
    expect(moved.statusCode).toBe(200);
    expect(
      dataOf<{ from: string; to: string }>(moved),
    ).toEqual({ from: 'notes/roundtrip.md', to: 'notes/moved.md' });
    const gone = await instance.inject({
      method: 'GET',
      url: notesUrl({ pluginId: PLUGIN_ID, workspaceId: WS_OPAQUE_FULL, relativePath: 'notes/roundtrip.md' }),
      headers: authHeaders('good-session'),
    });
    expect(gone.statusCode).toBe(404);
    expect((await readNote('notes/moved.md')).content).toBe('hello v2');
    expect(await auditCount('plugin_note_moved', PLUGIN_ID)).toBeGreaterThanOrEqual(1);

    const deleted = await instance.inject({
      method: 'DELETE',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath: 'notes/moved.md',
        expectedRevision: (await readNote('notes/moved.md')).revision,
      }),
    });
    expect(deleted.statusCode).toBe(200);
    expect(dataOf<{ path: string; deleted: boolean }>(deleted)).toEqual({
      path: 'notes/moved.md',
      deleted: true,
    });
    const goneAgain = await instance.inject({
      method: 'GET',
      url: notesUrl({ pluginId: PLUGIN_ID, workspaceId: WS_OPAQUE_FULL, relativePath: 'notes/moved.md' }),
      headers: authHeaders('good-session'),
    });
    expect(goneAgain.statusCode).toBe(404);
    expect(await auditCount('plugin_note_deleted', PLUGIN_ID)).toBeGreaterThanOrEqual(1);
  });

  it('open-or-create is idempotent at the file level and does not audit a second create', async () => {
    const before = await auditCount('plugin_note_created', PLUGIN_ID);
    const first = await createNote('notes/idem.md', 'first');
    expect(first.status).toBe('created');
    expect(await auditCount('plugin_note_created', PLUGIN_ID)).toBe(before + 1);
    const second = await createNote('notes/idem.md', 'second');
    expect(second.status).toBe('opened-existing');
    expect((await readNote('notes/idem.md')).content).toBe('first');
    expect(await auditCount('plugin_note_created', PLUGIN_ID)).toBe(before + 1);
  });

  it('write create semantics: 404 without create, 200 with create', async () => {
    const instance = app as FastifyInstance;
    const missing = await instance.inject({
      method: 'PUT',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({ relativePath: 'notes/new.md', content: 'x' }),
    });
    expect(missing.statusCode).toBe(404);
    const made = await instance.inject({
      method: 'PUT',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({ relativePath: 'notes/new.md', content: 'x', create: true }),
    });
    expect(made.statusCode).toBe(200);
    expect(dataOf<{ created: boolean }>(made).created).toBe(true);
    const again = await instance.inject({
      method: 'PUT',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({ relativePath: 'notes/new.md', content: 'y' }),
    });
    expect(again.statusCode).toBe(200);
    expect(dataOf<{ created: boolean }>(again).created).toBe(false);
  });

  it('delete with a stale revision is a 409 and the file stays; with the current revision it deletes', async () => {
    const instance = app as FastifyInstance;
    await createNote('notes/guard.md', 'keep me');
    const stale = await instance.inject({
      method: 'DELETE',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({ relativePath: 'notes/guard.md', expectedRevision: 'sha256:stale' }),
    });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale).code).toBe('revision_conflict');
    expect((await readNote('notes/guard.md')).content).toBe('keep me');
    const deleted = await instance.inject({
      method: 'DELETE',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath: 'notes/guard.md',
        expectedRevision: (await readNote('notes/guard.md')).revision,
      }),
    });
    expect(deleted.statusCode).toBe(200);
  });

  it('server permissions: outside the docs grant is 403 and nothing lands on disk; inside is 200', async () => {
    const instance = app as FastifyInstance;
    const outside = await instance.inject({
      method: 'PUT',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        workspaceId: WS_OPAQUE_DOCS,
        relativePath: 'other/x.md',
        content: 'nope',
        create: true,
      }),
    });
    expect(outside.statusCode).toBe(403);
    expect(errorOf(outside).code).toBe('forbidden');
    await expect(access(join(expectedRoot(), 'other', 'x.md'))).rejects.toThrow();
    const inside = await instance.inject({
      method: 'PUT',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        workspaceId: WS_OPAQUE_DOCS,
        relativePath: 'docs/y.md',
        content: 'yes',
        create: true,
      }),
    });
    expect(inside.statusCode).toBe(200);
    expect((await readNote('docs/y.md', WS_OPAQUE_DOCS)).content).toBe('yes');
  });

  it('server permissions: read-only host state cannot delete; a disabled plugin is 403', async () => {
    const instance = app as FastifyInstance;
    await createNote('notes/protected.md', 'keep');
    const blocked = await instance.inject({
      method: 'DELETE',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        workspaceId: WS_OPAQUE_READ_ONLY,
        relativePath: 'notes/protected.md',
      }),
    });
    expect(blocked.statusCode).toBe(403);
    expect(errorOf(blocked).code).toBe('forbidden');
    expect((await readNote('notes/protected.md')).content).toBe('keep');
    const disabled = await instance.inject({
      method: 'GET',
      url: notesUrl({
        pluginId: DISABLED_PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'notes/protected.md',
      }),
      headers: authHeaders('good-session'),
    });
    expect(disabled.statusCode).toBe(403);
    expect(errorOf(disabled).code).toBe('forbidden');
  });

  it('workspaceRoot from the client is ignored: the file lands under the session identity root', async () => {
    await createNote('notes/rootcheck.md', 'real root', {
      workspaceRoot: '/tmp/palsu',
    });
    const onDisk = await readFile(join(expectedRoot(), 'notes', 'rootcheck.md'), 'utf8');
    expect(onDisk).toBe('real root');
    await expect(access(join('/tmp', 'palsu', 'notes', 'rootcheck.md'))).rejects.toThrow();
  });

  it('missing pluginId or workspaceId is a 400', async () => {
    const instance = app as FastifyInstance;
    const noPlugin = await instance.inject({
      method: 'GET',
      url: notesUrl({ workspaceId: WS_OPAQUE_FULL, relativePath: 'a.md' }),
      headers: authHeaders('good-session'),
    });
    expect(noPlugin.statusCode).toBe(400);
    const noWorkspace = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_NOTES_OPEN_OR_CREATE_PATH,
      headers: authHeaders('good-session'),
      payload: { pluginId: PLUGIN_ID, relativePath: 'a.md', content: 'x' },
    });
    expect(noWorkspace.statusCode).toBe(400);
  });

  it('invalid note paths are 400', async () => {
    const instance = app as FastifyInstance;
    for (const relativePath of ['../x.md', '.notegen/x.md', 'x.txt', 'notes//x.md']) {
      const res = await instance.inject({
        method: 'GET',
        url: notesUrl({ pluginId: PLUGIN_ID, workspaceId: WS_OPAQUE_FULL, relativePath }),
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe('validation_failed');
    }
  });

  it('list paginates with limit and cursor, and lists directories', async () => {
    const instance = app as FastifyInstance;
    await createNote('list/a.md', 'a');
    await createNote('list/b.md', 'b');
    await createNote('list/c.md', 'c');
    const first = await instance.inject({
      method: 'GET',
      url: `${PLUGIN_WORKSPACE_NOTES_LIST_PATH}?${new URLSearchParams({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        folder: 'list',
        limit: '2',
      }).toString()}`,
      headers: authHeaders('good-session'),
    });
    expect(first.statusCode).toBe(200);
    const firstData = dataOf<{
      entries: Array<{ path: string; name: string }>;
      truncated: boolean;
      nextCursor?: string;
    }>(first);
    expect(firstData.entries.map((entry) => entry.path)).toEqual(['list/a.md', 'list/b.md']);
    expect(firstData.truncated).toBe(true);
    expect(typeof firstData.nextCursor).toBe('string');
    const second = await instance.inject({
      method: 'GET',
      url: `${PLUGIN_WORKSPACE_NOTES_LIST_PATH}?${new URLSearchParams({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        folder: 'list',
        limit: '2',
        cursor: firstData.nextCursor as string,
      }).toString()}`,
      headers: authHeaders('good-session'),
    });
    expect(second.statusCode).toBe(200);
    const secondData = dataOf<{
      entries: Array<{ path: string; name: string }>;
      truncated: boolean;
      nextCursor?: string;
    }>(second);
    expect(secondData.entries.map((entry) => entry.path)).toEqual(['list/c.md']);
    expect(secondData.truncated).toBe(false);
    expect(secondData.nextCursor).toBeUndefined();
    const root = await instance.inject({
      method: 'GET',
      url: `${PLUGIN_WORKSPACE_NOTES_LIST_PATH}?${new URLSearchParams({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
      }).toString()}`,
      headers: authHeaders('good-session'),
    });
    expect(root.statusCode).toBe(200);
    const rootData = dataOf<{ entries: Array<{ path: string; name: string }> }>(root);
    expect(rootData.entries.some((entry) => entry.path === 'list')).toBe(true);
  });

  it('attachments round-trip, duplicate 409, bad extension 400, missing 404', async () => {
    const instance = app as FastifyInstance;
    const bytes = Buffer.from('png-bytes', 'utf8');
    const created = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_ATTACHMENTS_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath: 'img/logo.png',
        base64: bytes.toString('base64'),
      }),
    });
    expect(created.statusCode).toBe(201);
    expect(dataOf<{ path: string; size: number }>(created)).toEqual({
      path: 'img/logo.png',
      size: bytes.length,
    });
    expect(await auditCount('plugin_attachment_created', PLUGIN_ID)).toBeGreaterThanOrEqual(1);
    const read = await instance.inject({
      method: 'GET',
      url: attachmentsUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'img/logo.png',
      }),
      headers: authHeaders('good-session'),
    });
    expect(read.statusCode).toBe(200);
    const readData = dataOf<{ base64: string }>(read);
    expect(Buffer.from(readData.base64, 'base64').equals(bytes)).toBe(true);
    const duplicate = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_ATTACHMENTS_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath: 'img/logo.png',
        base64: bytes.toString('base64'),
      }),
    });
    expect(duplicate.statusCode).toBe(409);
    expect(errorOf(duplicate).code).toBe('already_exists');
    const badExt = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_ATTACHMENTS_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({ relativePath: 'img/x.exe', base64: bytes.toString('base64') }),
    });
    expect(badExt.statusCode).toBe(400);
    expect(errorOf(badExt).code).toBe('validation_failed');
    const missing = await instance.inject({
      method: 'GET',
      url: attachmentsUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'img/nope.png',
      }),
      headers: authHeaders('good-session'),
    });
    expect(missing.statusCode).toBe(404);
    expect(errorOf(missing).code).toBe('not_found');
  });

  it('attachments: create over 1 MiB is 413 and read over 1 MiB is 413', async () => {
    const instance = app as FastifyInstance;
    const big = Buffer.alloc(1024 * 1024 + 1, 'x');
    const over = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_ATTACHMENTS_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath: 'img/big.png',
        base64: big.toString('base64'),
      }),
    });
    expect(over.statusCode).toBe(413);
    expect(errorOf(over).code).toBe('payload_too_large');
    await writeFile(join(expectedRoot(), 'big.pdf'), Buffer.alloc(2 * 1024 * 1024, 'y'));
    const read = await instance.inject({
      method: 'GET',
      url: attachmentsUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'big.pdf',
      }),
      headers: authHeaders('good-session'),
    });
    expect(read.statusCode).toBe(413);
    expect(errorOf(read).code).toBe('payload_too_large');
  });

  it('preview-chunk: middle chunk, past-end length returns the rest, outside offset is 400', async () => {
    const instance = app as FastifyInstance;
    const content = '0123456789abcdef';
    await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_ATTACHMENTS_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath: 'docs/preview.txt',
        base64: Buffer.from(content, 'utf8').toString('base64'),
      }),
    });
    const middle = await instance.inject({
      method: 'GET',
      url: previewUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'docs/preview.txt',
        offset: '4',
        length: '4',
      }),
      headers: authHeaders('good-session'),
    });
    expect(middle.statusCode).toBe(200);
    expect(Buffer.from(dataOf<{ base64: string }>(middle).base64, 'base64').toString('utf8')).toBe(
      '4567',
    );
    const pastEnd = await instance.inject({
      method: 'GET',
      url: previewUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'docs/preview.txt',
        offset: '14',
        length: '10',
      }),
      headers: authHeaders('good-session'),
    });
    expect(pastEnd.statusCode).toBe(200);
    expect(Buffer.from(dataOf<{ base64: string }>(pastEnd).base64, 'base64').toString('utf8')).toBe(
      'ef',
    );
    const outside = await instance.inject({
      method: 'GET',
      url: previewUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'docs/preview.txt',
        offset: '16',
        length: '4',
      }),
      headers: authHeaders('good-session'),
    });
    expect(outside.statusCode).toBe(400);
    expect(errorOf(outside).code).toBe('validation_failed');
    const missingLength = await instance.inject({
      method: 'GET',
      url: previewUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'docs/preview.txt',
        offset: '0',
      }),
      headers: authHeaders('good-session'),
    });
    expect(missingLength.statusCode).toBe(400);
    const noPermission = await instance.inject({
      method: 'GET',
      url: previewUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_READ_ONLY,
        relativePath: 'docs/preview.txt',
        offset: '0',
        length: '4',
      }),
      headers: authHeaders('good-session'),
    });
    expect(noPermission.statusCode).toBe(403);
    expect(errorOf(noPermission).code).toBe('forbidden');
  });

  it('note size limit: write and open-or-create over 2 MiB are 413 and the old file is untouched', async () => {
    const instance = app as FastifyInstance;
    const big = 'x'.repeat(2 * 1024 * 1024 + 1);
    const over = await instance.inject({
      method: 'PUT',
      url: PLUGIN_WORKSPACE_NOTES_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({ relativePath: 'notes/big.md', content: big, create: true }),
    });
    expect(over.statusCode).toBe(413);
    expect(errorOf(over).code).toBe('payload_too_large');
    await createNote('notes/big-keep.md', 'keep');
    const overCreate = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_NOTES_OPEN_OR_CREATE_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({
        relativePath: 'notes/big-keep.md',
        initialContent: big,
        idempotencyKey: 'big-keep-1',
      }),
    });
    expect(overCreate.statusCode).toBe(413);
    expect((await readNote('notes/big-keep.md')).content).toBe('keep');
  });

  it('move to the same path is a 200 no-op; move onto an existing file is 409', async () => {
    const instance = app as FastifyInstance;
    await createNote('notes/m1.md', 'm1');
    const noop = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_NOTES_MOVE_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({ from: 'notes/m1.md', to: 'notes/m1.md' }),
    });
    expect(noop.statusCode).toBe(200);
    expect(dataOf<{ from: string; to: string }>(noop)).toEqual({
      from: 'notes/m1.md',
      to: 'notes/m1.md',
    });
    expect((await readNote('notes/m1.md')).content).toBe('m1');
    await createNote('notes/m2.md', 'm2');
    const conflict = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_NOTES_MOVE_PATH,
      headers: authHeaders('good-session'),
      payload: noteBody({ from: 'notes/m1.md', to: 'notes/m2.md' }),
    });
    expect(conflict.statusCode).toBe(409);
    expect(errorOf(conflict).code).toBe('already_exists');
    expect((await readNote('notes/m1.md')).content).toBe('m1');
    expect((await readNote('notes/m2.md')).content).toBe('m2');
  });

  it('isolation: another user sees 404 for the first user plugin and workspace state', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: notesUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'notes/protected.md',
      }),
      headers: authHeaders('second-session'),
    });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe('not_found');
    const create = await instance.inject({
      method: 'POST',
      url: PLUGIN_WORKSPACE_NOTES_OPEN_OR_CREATE_PATH,
      headers: authHeaders('second-session'),
      payload: noteBody({ relativePath: 'notes/other-user.md', initialContent: 'x' }),
    });
    expect(create.statusCode).toBe(404);
    expect(errorOf(create).code).toBe('not_found');
  });

  it('answers 503 plugin_disabled while the kill switch is active', async () => {
    const instance = app as FastifyInstance;
    await db
      .update(pluginControl)
      .set({ killSwitchActive: true })
      .where(eq(pluginControl.id, 1));
    const res = await instance.inject({
      method: 'GET',
      url: notesUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'notes/protected.md',
      }),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('plugin_disabled');
    await db
      .update(pluginControl)
      .set({ killSwitchActive: false })
      .where(eq(pluginControl.id, 1));
  });

  it('answers 403 plugin_phase_off while the phase is below p2', async () => {
    const instance = app as FastifyInstance;
    await db.update(pluginControl).set({ phase: 'p1' }).where(eq(pluginControl.id, 1));
    const res = await instance.inject({
      method: 'GET',
      url: notesUrl({
        pluginId: PLUGIN_ID,
        workspaceId: WS_OPAQUE_FULL,
        relativePath: 'notes/protected.md',
      }),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe('plugin_phase_off');
    await db.update(pluginControl).set({ phase: 'p2' }).where(eq(pluginControl.id, 1));
  });
});
