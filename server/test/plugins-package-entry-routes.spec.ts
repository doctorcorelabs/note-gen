// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Route tests for the E2 package entry endpoint (desain E2 seksi
// 1-5, draf AD-1209): GET /api/plugins/{pluginId}/entry returns
// the active entry source byte-identical to the imported source,
// with expectedVersion and expectedContentHash guards, 409
// revision_conflict on a guard mismatch, 503 plugin_disabled
// while the kill switch is active, and 403 plugin_phase_off
// while the phase is off.
//
// Database tests run only when PLUGINS_PACKAGE_ENTRY_DATABASE_URL
// is set; they seed one user plus one plugin row without an
// entry source, set the control row to phase p1 with the switch
// off, and exercise the routes through a standalone Fastify app
// with the frozen auth hooks (the
// plugins-kill-switch-routes.spec.ts pattern). Example:
//   PLUGINS_PACKAGE_ENTRY_DATABASE_URL=<redacted>
//
// The suite is order-sensitive by design: the first database
// test imports the hello-plugin fixture through POST
// /api/plugins/import and keeps the issued contentHash for the
// entry tests, and the kill switch and the phase are global, so
// the flip tests run last and restore phase p1 with the switch
// off at the end.

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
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
import { createDb, pluginControl, pluginInstalls, users, type Database } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  PLUGIN_IMPORT_PATH,
  registerPluginImportRoutes,
} from '../src/routes/plugins-import.js';
import {
  PLUGIN_ENTRY_PATH,
  registerPluginPackageEntryRoutes,
} from '../src/routes/plugins-package-entry.js';

const TEST_DATABASE_URL = process.env['PLUGINS_PACKAGE_ENTRY_DATABASE_URL'];
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEST_ORIGIN = 'https://app.example.invalid';
const PLUGIN_ID = 'hello-plugin';
const NO_ENTRY_PLUGIN_ID = 'no-entry-plugin';
const ENTRY_SOURCE = "export function hello() { return 'hello'; }";
const VERSION = '1.0.0';
const WRONG_HASH = '0'.repeat(64);

let adminId = '';
let userId = '';
let db: Database;
let closeDb: () => Promise<void>;
let app: FastifyInstance | undefined;
// Content hash issued by the import test below; the entry tests
// use it as the expected hash.
let importedContentHash = '';

const ADMIN_PRINCIPAL: SessionPrincipal = { userId: '', role: 'admin', sessionId: 'admin-session' };
const USER_PRINCIPAL: SessionPrincipal = { userId: '', role: 'user', sessionId: 'good-session' };

const verifySession: VerifySessionFn = async ({ sessionId }) => {
  if (sessionId === 'admin-session') return { ...ADMIN_PRINCIPAL, userId: adminId };
  if (sessionId === 'good-session') return { ...USER_PRINCIPAL, userId: userId };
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

async function setup(dbHandle: Database | null): Promise<FastifyInstance> {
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
  await registerPluginPackageEntryRoutes(instance, { db: dbHandle });
  await registerPluginImportRoutes(instance, { db: dbHandle });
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

function entryUrl(pluginId: string, query = ''): string {
  const path = PLUGIN_ENTRY_PATH.replace(':pluginId', pluginId);
  return query === '' ? path : `${path}?${query}`;
}

function guardQuery(version: string, contentHash: string): string {
  return `expectedVersion=${encodeURIComponent(version)}&expectedContentHash=${encodeURIComponent(contentHash)}`;
}

// No-database wiring checks: these run always, without a
// database. They prove the route is registered, the auth hook
// runs before the kill-switch preHandler (401 without a
// session), and the route fails closed with 503
// service_unavailable when no database is configured. They do
// not prove the entry itself: that needs the database tests
// below.
describe('plugin package entry without a database', () => {
  let noDbApp: FastifyInstance | undefined;

  beforeAll(async () => {
    noDbApp = await setup(null);
  });

  afterAll(async () => {
    if (noDbApp !== undefined) {
      await noDbApp.close();
      noDbApp = undefined;
    }
    app = undefined;
  });

  it('answers 401 without a session', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery(VERSION, WRONG_HASH)),
    });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });

  it('answers 503 service_unavailable with a session and no database', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery(VERSION, WRONG_HASH)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });
});

describe.skipIf(TEST_DATABASE_URL === undefined)('GET /api/plugins/{pluginId}/entry (E2)', () => {
  beforeAll(async () => {
    const url = TEST_DATABASE_URL as string;
    await ensureDatabaseExists(url);
    await runMigrations({ databaseUrl: url });
    const handle = createDb(url, { max: 5 });
    db = handle.db;
    closeDb = handle.close;
    const stamp = Date.now();
    const [admin] = await db
      .insert(users)
      .values({ email: `package-entry-admin-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    const [user] = await db
      .insert(users)
      .values({ email: `package-entry-user-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    adminId = admin.id;
    userId = user.id;
    await db.insert(pluginInstalls).values({
      userId,
      pluginId: NO_ENTRY_PLUGIN_ID,
      version: VERSION,
      contentHash: WRONG_HASH,
      source: 'local',
      manifest: {
        manifestVersion: 1,
        id: NO_ENTRY_PLUGIN_ID,
        name: 'No Entry Plugin',
        version: VERSION,
        platforms: ['web'],
      },
      entrySource: null,
      locale: null,
      usage: null,
      previousVersion: null,
      pendingActivation: null,
    });
    await db
      .insert(pluginControl)
      .values({ id: 1, phase: 'p1', killSwitchActive: false })
      .onConflictDoNothing();
    await db
      .update(pluginControl)
      .set({ phase: 'p1', killSwitchActive: false })
      .where(eq(pluginControl.id, 1));
    await setup(db);
  }, 120_000);

  afterAll(async () => {
    if (app !== undefined) {
      await app.close();
      app = undefined;
    }
    await closeDb();
  });

  it('imports the hello-plugin fixture and reads its entry byte-identical', async () => {
    const instance = app as FastifyInstance;
    const entryBytes = Buffer.byteLength(ENTRY_SOURCE, 'utf8');
    const imported = await instance.inject({
      method: 'POST',
      url: PLUGIN_IMPORT_PATH,
      headers: authHeaders('good-session'),
      payload: {
        entries: [
          {
            path: 'index.js',
            uncompressedSize: entryBytes,
            compressedSize: entryBytes,
            isDirectory: false,
            isSymlink: false,
          },
        ],
        archiveBytes: entryBytes,
        manifest: {
          manifestVersion: 1,
          id: PLUGIN_ID,
          name: 'Hello Plugin',
          version: VERSION,
          entry: 'index.js',
          platforms: ['web'],
        },
        files: [{ path: 'index.js', content: ENTRY_SOURCE }],
      },
    });
    expect(imported.statusCode).toBe(201);
    const importedBody = imported.json() as {
      ok: boolean;
      data: { pluginId: string; version: string; contentHash: string };
    };
    expect(importedBody.ok).toBe(true);
    expect(importedBody.data.pluginId).toBe(PLUGIN_ID);
    expect(importedBody.data.version).toBe(VERSION);
    importedContentHash = importedBody.data.contentHash;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery(VERSION, importedContentHash)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; data: { source: string; version: string; contentHash: string } };
    expect(body.ok).toBe(true);
    expect(body.data.source).toBe(ENTRY_SOURCE);
    expect(body.data.version).toBe(VERSION);
    expect(body.data.contentHash).toBe(importedContentHash);
  });

  it('answers 401 without a session', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery(VERSION, importedContentHash)),
    });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });

  it('returns the entry source byte-identical with version and contentHash', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery(VERSION, importedContentHash)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; data: { source: string; version: string; contentHash: string } };
    expect(body.ok).toBe(true);
    expect(body.data.source).toBe(ENTRY_SOURCE);
    expect(body.data.version).toBe(VERSION);
    expect(body.data.contentHash).toBe(importedContentHash);
  });

  it('answers 404 for an unknown plugin', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl('missing-plugin', guardQuery(VERSION, importedContentHash)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe('not_found');
  });

  it('answers 404 for a plugin installed by another user', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery(VERSION, importedContentHash)),
      headers: authHeaders('admin-session'),
    });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe('not_found');
  });

  it('answers 404 with entry_not_found for a plugin without an entry source', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(NO_ENTRY_PLUGIN_ID, guardQuery(VERSION, WRONG_HASH)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(404);
    const error = errorOf(res);
    expect(error.code).toBe('not_found');
    expect(error.details['reason']).toBe('entry_not_found');
  });

  it('answers 409 version_mismatch for a wrong expectedVersion', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery('2.0.0', importedContentHash)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(409);
    const error = errorOf(res);
    expect(error.code).toBe('revision_conflict');
    expect(error.details['reason']).toBe('version_mismatch');
    expect(error.details['expectedVersion']).toBe('2.0.0');
    expect(error.details['currentVersion']).toBe(VERSION);
  });

  it('answers 409 hash_mismatch for a wrong expectedContentHash', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery(VERSION, WRONG_HASH)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(409);
    const error = errorOf(res);
    expect(error.code).toBe('revision_conflict');
    expect(error.details['reason']).toBe('hash_mismatch');
    expect(error.details['expectedContentHash']).toBe(WRONG_HASH);
    expect(error.details['currentContentHash']).toBe(importedContentHash);
  });

  it('answers 400 for a missing guard query', async () => {
    const instance = app as FastifyInstance;
    const missingHash = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, `expectedVersion=${VERSION}`),
      headers: authHeaders('good-session'),
    });
    expect(missingHash.statusCode).toBe(400);
    const missingHashError = errorOf(missingHash);
    expect(missingHashError.code).toBe('validation_failed');
    expect(missingHashError.details['field']).toBe('expectedContentHash');
    const missingVersion = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, `expectedContentHash=${importedContentHash}`),
      headers: authHeaders('good-session'),
    });
    expect(missingVersion.statusCode).toBe(400);
    const missingVersionError = errorOf(missingVersion);
    expect(missingVersionError.code).toBe('validation_failed');
    expect(missingVersionError.details['field']).toBe('expectedVersion');
  });

  it('answers 503 plugin_disabled while the kill switch is active', async () => {
    const instance = app as FastifyInstance;
    await db
      .update(pluginControl)
      .set({ killSwitchActive: true })
      .where(eq(pluginControl.id, 1));
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery(VERSION, importedContentHash)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('plugin_disabled');
    await db
      .update(pluginControl)
      .set({ killSwitchActive: false })
      .where(eq(pluginControl.id, 1));
  });

  it('answers 403 plugin_phase_off while the phase is off', async () => {
    const instance = app as FastifyInstance;
    await db.update(pluginControl).set({ phase: 'off' }).where(eq(pluginControl.id, 1));
    const res = await instance.inject({
      method: 'GET',
      url: entryUrl(PLUGIN_ID, guardQuery(VERSION, importedContentHash)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe('plugin_phase_off');
    await db.update(pluginControl).set({ phase: 'p1' }).where(eq(pluginControl.id, 1));
  });
});
