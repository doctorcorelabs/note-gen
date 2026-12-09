// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Route tests for the E3 package endpoints (desain E3 seksi
// 3.4, draf AD-1217): GET /api/plugins/{pluginId}/locale and
// GET /api/plugins/{pluginId}/resources, plus the E3 import
// change that fills the resources column from
// manifest.resources. Locale answers { messages } from the
// active row (or { messages: null } for a missing locale);
// resources answers { base64 } for exactly one stored key.
// Both demand expectedVersion and expectedContentHash (409 on a
// guard mismatch), answer 404 for an uninstalled plugin, 503
// plugin_disabled while the kill switch is active, and 403
// plugin_phase_off while the phase is below p2. Usage stays
// without a handler: GET /api/plugins/{pluginId}/usage must
// not answer 200.
//
// Database tests run only when PLUGINS_PACKAGE_DATABASE_URL is
// set; they import one plugin with a locale and resources
// through POST /api/plugins/import and exercise the routes
// through a standalone Fastify app with the frozen auth hooks
// (the plugins-package-entry-routes.spec.ts pattern). Example:
//   PLUGINS_PACKAGE_DATABASE_URL=<redacted>
//
// The suite is order-sensitive by design: the first database
// test imports the fixture plugin and keeps the issued
// contentHash for the locale/resource tests, and the kill switch
// and the phase are global, so the flip tests run last and
// restore phase p2 with the switch off at the end.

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
  collectPluginResources,
  registerPluginImportRoutes,
} from '../src/routes/plugins-import.js';
import {
  PLUGIN_LOCALE_PATH,
  PLUGIN_RESOURCES_PATH,
  registerPluginPackageRoutes,
} from '../src/routes/plugins-package.js';
import {
  createReadPluginLocaleHandler,
} from '../../src/lib/platform/invoke/plugin-read-locale-handler.js';
import { createReadPluginResourceHandler } from '../../src/lib/platform/invoke/plugin-read-resource-handler.js';
import type { InvokeHandlerContext } from '../../src/lib/platform/invoke/handlers.js';

const TEST_DATABASE_URL = process.env['PLUGINS_PACKAGE_DATABASE_URL'];
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEST_ORIGIN = 'https://app.example.invalid';
const PLUGIN_ID = 'locale-resource-plugin';
const VERSION = '1.0.0';
const WRONG_HASH = '0'.repeat(64);
const ENTRY_SOURCE = "export function hello() { return 'hello'; }";
const LOCALE_ID = JSON.stringify({ hello: 'Halo', bye: 'Dadah' });
const LOCALE_EN = JSON.stringify({ hello: 'Hello', bye: 'Goodbye' });
const RENDER_SCRIPT = "export function render() { return '<svg/>'; }";
const RENDER_DATA = JSON.stringify({ theme: 'dark' });

let adminId = '';
let userId = '';
let db: Database;
let closeDb: () => Promise<void>;
let app: FastifyInstance | undefined;
// Content hash issued by the import test below; the locale and
// resource tests use it as the expected hash.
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
  await registerPluginPackageRoutes(instance, { db: dbHandle });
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

function localeUrl(pluginId: string, query = ''): string {
  const path = PLUGIN_LOCALE_PATH.replace(':pluginId', pluginId);
  return query === '' ? path : `${path}?${query}`;
}

function resourcesUrl(pluginId: string, query = ''): string {
  const path = PLUGIN_RESOURCES_PATH.replace(':pluginId', pluginId);
  return query === '' ? path : `${path}?${query}`;
}

function guardQuery(version: string, contentHash: string): string {
  return `expectedVersion=${encodeURIComponent(version)}&expectedContentHash=${encodeURIComponent(contentHash)}`;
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
  path: string,
  query: Record<string, string>,
): InvokeHandlerContext {
  return {
    route: { command, method: 'GET', path, group: 'plugins', phase: '3b' },
    args: {},
    request: { method: 'GET', path, query, body: undefined },
  };
}

interface ImportFileInput {
  path: string;
  content: string;
}

function importPayload(manifest: Record<string, unknown>, files: ImportFileInput[]) {
  const entries = files.map((file) => ({
    path: file.path,
    uncompressedSize: Buffer.byteLength(file.content, 'utf8'),
    compressedSize: Buffer.byteLength(file.content, 'utf8'),
    isDirectory: false,
    isSymlink: false,
  }));
  const archiveBytes = entries.reduce((sum, entry) => sum + entry.uncompressedSize, 0);
  return { entries, archiveBytes, manifest, files };
}

function localeResourceManifest(): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: PLUGIN_ID,
    name: 'Locale Resource Plugin',
    version: VERSION,
    entry: 'index.js',
    platforms: ['web'],
    locales: { id: 'locales/id.json', en: 'locales/en.json' },
    resources: {
      languages: [{ locale: 'id', name: 'Bahasa Indonesia', messages: 'locales/id.json' }],
      codeBlockRenderers: [
        {
          id: 'r1',
          name: 'Renderer One',
          languages: ['js'],
          script: 'render.js',
          assets: ['data.json'],
        },
      ],
    },
  };
}

function localeResourceFiles(): ImportFileInput[] {
  return [
    { path: 'index.js', content: ENTRY_SOURCE },
    { path: 'locales/id.json', content: LOCALE_ID },
    { path: 'locales/en.json', content: LOCALE_EN },
    { path: 'render.js', content: RENDER_SCRIPT },
    { path: 'data.json', content: RENDER_DATA },
    { path: 'unreferenced.txt', content: 'never stored' },
  ];
}

// Unit: collectPluginResources (no database).
describe('collectPluginResources', () => {
  it('stores only manifest-referenced files as base64 under normalized paths', () => {
    const byPath = new Map(localeResourceFiles().map((file) => [file.path, file.content]));
    const resources = collectPluginResources(localeResourceManifest(), byPath);
    expect(resources).not.toBeNull();
    expect(Object.keys(resources as Record<string, string>).sort()).toEqual([
      'data.json',
      'locales/id.json',
      'render.js',
    ]);
    expect((resources as Record<string, string>)['locales/id.json']).toBe(
      Buffer.from(LOCALE_ID, 'utf8').toString('base64'),
    );
    expect((resources as Record<string, string>)['render.js']).toBe(
      Buffer.from(RENDER_SCRIPT, 'utf8').toString('base64'),
    );
    expect((resources as Record<string, string>)['data.json']).toBe(
      Buffer.from(RENDER_DATA, 'utf8').toString('base64'),
    );
    // The unreferenced file and the en locale (not named by
    // resources.languages) are never stored.
    expect((resources as Record<string, string>)['unreferenced.txt']).toBeUndefined();
    expect((resources as Record<string, string>)['locales/en.json']).toBeUndefined();
  });

  it('returns null when the manifest declares no resources', () => {
    const manifest: Record<string, unknown> = {
      manifestVersion: 1,
      id: 'plain-plugin',
      name: 'Plain',
      version: '1.0.0',
    };
    expect(collectPluginResources(manifest, new Map())).toBeNull();
  });

  it('rejects a referenced file that is missing from the package', () => {
    const manifest = localeResourceManifest();
    const byPath = new Map([['index.js', ENTRY_SOURCE]]);
    expect(() => collectPluginResources(manifest, byPath)).toThrow();
  });

  it('rejects a malformed resources shape', () => {
    const byPath = new Map([['index.js', ENTRY_SOURCE]]);
    expect(() =>
      collectPluginResources({ resources: { languages: [{ messages: 42 }] } }, byPath),
    ).toThrow();
    expect(() =>
      collectPluginResources({ resources: 'nope' }, byPath),
    ).toThrow();
  });

  it('rejects a single resource file over 1 MiB with 413', () => {
    const big = 'x'.repeat(1024 * 1024 + 1);
    const manifest: Record<string, unknown> = {
      resources: { codeBlockRenderers: [{ script: 'big.js' }] },
    };
    let caught: unknown;
    try {
      collectPluginResources(manifest, new Map([['big.js', big]]));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect((caught as { statusCode?: number }).statusCode).toBe(413);
    expect((caught as { code?: string }).code).toBe('payload_too_large');
  });

  it('rejects a resources map over 5 MiB total with 413', () => {
    const oneMiB = 'y'.repeat(1024 * 1024);
    const files = Array.from({ length: 6 }, (_value, index) => `asset${index}.bin`);
    const manifest: Record<string, unknown> = {
      resources: {
        codeBlockRenderers: [{ script: 'a.js', assets: files }],
      },
    };
    const byPath = new Map<string, string>([['a.js', 'x']]);
    for (const file of files) {
      byPath.set(file, oneMiB);
    }
    let caught: unknown;
    try {
      collectPluginResources(manifest, byPath);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect((caught as { statusCode?: number }).statusCode).toBe(413);
  });
});

// Unit: invoke handlers (no database, stub fetch).
describe('plugin_read_locale and plugin_read_resource handlers', () => {
  it('returns data.messages for the locale handler', async () => {
    const fetchImpl = async () =>
      jsonResponse(200, { ok: true, data: { messages: { hello: 'Halo' } } });
    const handler = createReadPluginLocaleHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => 'tok-123',
    });
    const result = await handler(
      invokeContext(
        'plugin_read_locale',
        `/api/plugins/${PLUGIN_ID}/locale`,
        { locale: 'id', expectedVersion: VERSION, expectedContentHash: 'abc' },
      ),
    );
    expect(result).toEqual({ hello: 'Halo' });
  });

  it('returns null messages for the locale handler when the plugin has no such locale', async () => {
    const fetchImpl = async () => jsonResponse(200, { ok: true, data: { messages: null } });
    const handler = createReadPluginLocaleHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await handler(
      invokeContext(
        'plugin_read_locale',
        `/api/plugins/${PLUGIN_ID}/locale`,
        { locale: 'fr', expectedVersion: VERSION, expectedContentHash: 'abc' },
      ),
    );
    expect(result).toBeNull();
  });

  it('propagates the server envelope code on a 409 guard mismatch', async () => {
    const fetchImpl = async () =>
      jsonResponse(409, {
        ok: false,
        error: { code: 'revision_conflict', message: 'The installed plugin version does not match.' },
      });
    const handler = createReadPluginLocaleHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(
      handler(
        invokeContext(
          'plugin_read_locale',
          `/api/plugins/${PLUGIN_ID}/locale`,
          { locale: 'id', expectedVersion: '2.0.0', expectedContentHash: 'abc' },
        ),
      ),
    ).rejects.toThrow('revision_conflict');
  });

  it('returns data.base64 for the resource handler', async () => {
    const base64 = Buffer.from(RENDER_SCRIPT, 'utf8').toString('base64');
    const fetchImpl = async () => jsonResponse(200, { ok: true, data: { base64 } });
    const handler = createReadPluginResourceHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => 'tok-123',
    });
    const result = await handler(
      invokeContext(
        'plugin_read_resource',
        `/api/plugins/${PLUGIN_ID}/resources`,
        { path: 'render.js', expectedVersion: VERSION, expectedContentHash: 'abc' },
      ),
    );
    expect(result).toBe(base64);
  });

  it('rejects a malformed resource response', async () => {
    const fetchImpl = async () => jsonResponse(200, { ok: true, data: { base64: 42 } });
    const handler = createReadPluginResourceHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(
      handler(
        invokeContext(
          'plugin_read_resource',
          `/api/plugins/${PLUGIN_ID}/resources`,
          { path: 'render.js', expectedVersion: VERSION, expectedContentHash: 'abc' },
        ),
      ),
    ).rejects.toThrow('not valid');
  });
});

// No-database wiring checks: these run always, without a
// database. They prove the routes are registered, the auth hook
// runs before the kill-switch preHandler (401 without a
// session), and the routes fail closed with 503
// service_unavailable when no database is configured.
describe('plugin package routes without a database', () => {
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

  it('answers 401 without a session on locale', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, `locale=id&${guardQuery(VERSION, WRONG_HASH)}`),
    });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });

  it('answers 503 service_unavailable with a session and no database on locale', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, `locale=id&${guardQuery(VERSION, WRONG_HASH)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });

  it('answers 503 service_unavailable with a session and no database on resources', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: resourcesUrl(PLUGIN_ID, `path=render.js&${guardQuery(VERSION, WRONG_HASH)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });
});

describe.skipIf(TEST_DATABASE_URL === undefined)('GET /api/plugins/{pluginId}/locale and /resources (E3)', () => {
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
      .values({ email: `package-admin-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    const [user] = await db
      .insert(users)
      .values({ email: `package-user-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    adminId = admin.id;
    userId = user.id;
    await db
      .insert(pluginControl)
      .values({ id: 1, phase: 'p2', killSwitchActive: false })
      .onConflictDoNothing();
    await db
      .update(pluginControl)
      .set({ phase: 'p2', killSwitchActive: false })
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

  it('imports the fixture plugin with locale and resources', async () => {
    const instance = app as FastifyInstance;
    const imported = await instance.inject({
      method: 'POST',
      url: PLUGIN_IMPORT_PATH,
      headers: authHeaders('good-session'),
      payload: importPayload(localeResourceManifest(), localeResourceFiles()),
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
    // The import stored the resources map: read it back from
    // the row directly.
    const [row] = await db
      .select()
      .from(pluginInstalls)
      .where(eq(pluginInstalls.pluginId, PLUGIN_ID));
    expect(row).toBeDefined();
    expect(Object.keys(row?.resources ?? {}).sort()).toEqual([
      'data.json',
      'locales/id.json',
      'render.js',
    ]);
  });

  it('returns the id locale messages byte-identical to the imported file', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, `locale=id&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; data: { messages: Record<string, string> | null } };
    expect(body.ok).toBe(true);
    expect(body.data.messages).toEqual({ hello: 'Halo', bye: 'Dadah' });
  });

  it('returns { messages: null } for a locale the plugin does not have', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, `locale=fr&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; data: { messages: Record<string, string> | null } };
    expect(body.ok).toBe(true);
    expect(body.data.messages).toBeNull();
  });

  it('answers 409 version_mismatch for a wrong expectedVersion on locale', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, `locale=id&${guardQuery('2.0.0', importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(409);
    const error = errorOf(res);
    expect(error.code).toBe('revision_conflict');
    expect(error.details['reason']).toBe('version_mismatch');
  });

  it('answers 409 hash_mismatch for a wrong expectedContentHash on locale', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, `locale=id&${guardQuery(VERSION, WRONG_HASH)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(409);
    const error = errorOf(res);
    expect(error.code).toBe('revision_conflict');
    expect(error.details['reason']).toBe('hash_mismatch');
  });

  it('answers 400 for a missing locale query', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, guardQuery(VERSION, importedContentHash)),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(400);
    const error = errorOf(res);
    expect(error.code).toBe('validation_failed');
    expect(error.details['field']).toBe('locale');
  });

  it('answers 404 for an unknown plugin on locale', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: localeUrl('missing-plugin', `locale=id&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe('not_found');
  });

  it('answers 404 for a plugin installed by another user on locale', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, `locale=id&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('admin-session'),
    });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe('not_found');
  });

  it('returns the renderer script base64 byte-identical to the imported file', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: resourcesUrl(PLUGIN_ID, `path=render.js&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; data: { base64: string } };
    expect(body.ok).toBe(true);
    expect(Buffer.from(body.data.base64, 'base64').toString('utf8')).toBe(RENDER_SCRIPT);
  });

  it('returns the renderer asset base64 byte-identical to the imported file', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: resourcesUrl(PLUGIN_ID, `path=data.json&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; data: { base64: string } };
    expect(Buffer.from(body.data.base64, 'base64').toString('utf8')).toBe(RENDER_DATA);
  });

  it('answers 404 resource_not_found for a path outside the manifest resources', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: resourcesUrl(
        PLUGIN_ID,
        `path=${encodeURIComponent('unreferenced.txt')}&${guardQuery(VERSION, importedContentHash)}`,
      ),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(404);
    const error = errorOf(res);
    expect(error.code).toBe('not_found');
    expect(error.details['reason']).toBe('resource_not_found');
  });

  it('answers 400 for traversal, leading slash, and backslash resource paths', async () => {
    const instance = app as FastifyInstance;
    for (const badPath of ['../render.js', '/render.js', 'a\\render.js']) {
      const res = await instance.inject({
        method: 'GET',
        url: resourcesUrl(
          PLUGIN_ID,
          `path=${encodeURIComponent(badPath)}&${guardQuery(VERSION, importedContentHash)}`,
        ),
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe('validation_failed');
    }
  });

  it('answers 409 version_mismatch for a wrong expectedVersion on resources', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: resourcesUrl(PLUGIN_ID, `path=render.js&${guardQuery('2.0.0', importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).details['reason']).toBe('version_mismatch');
  });

  it('rejects an import whose referenced resource file is over 1 MiB with 413', async () => {
    const instance = app as FastifyInstance;
    const big = 'x'.repeat(1024 * 1024 + 1);
    const manifest: Record<string, unknown> = {
      manifestVersion: 1,
      id: 'big-resource-plugin',
      name: 'Big Resource Plugin',
      version: '1.0.0',
      entry: 'index.js',
      platforms: ['web'],
      resources: { codeBlockRenderers: [{ script: 'big.js' }] },
    };
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_IMPORT_PATH,
      headers: authHeaders('good-session'),
      payload: importPayload(manifest, [
        { path: 'index.js', content: ENTRY_SOURCE },
        { path: 'big.js', content: big },
      ]),
    });
    expect(res.statusCode).toBe(413);
    expect(errorOf(res).code).toBe('payload_too_large');
  });

  it('rejects an import whose referenced resource file is missing with 400', async () => {
    const instance = app as FastifyInstance;
    const manifest: Record<string, unknown> = {
      manifestVersion: 1,
      id: 'missing-resource-plugin',
      name: 'Missing Resource Plugin',
      version: '1.0.0',
      entry: 'index.js',
      platforms: ['web'],
      resources: { codeBlockRenderers: [{ script: 'gone.js' }] },
    };
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_IMPORT_PATH,
      headers: authHeaders('good-session'),
      payload: importPayload(manifest, [{ path: 'index.js', content: ENTRY_SOURCE }]),
    });
    expect(res.statusCode).toBe(400);
    const error = errorOf(res);
    expect(error.code).toBe('validation_failed');
    expect(error.details['pluginError']).toBe('InvalidManifest');
  });

  it('answers 404 (no route) for usage, which stays without a handler', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: `/api/plugins/${PLUGIN_ID}/usage?locale=id&${guardQuery(VERSION, importedContentHash)}`,
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(404);
  });

  it('answers 503 plugin_disabled while the kill switch is active', async () => {
    const instance = app as FastifyInstance;
    await db
      .update(pluginControl)
      .set({ killSwitchActive: true })
      .where(eq(pluginControl.id, 1));
    const localeRes = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, `locale=id&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(localeRes.statusCode).toBe(503);
    expect(errorOf(localeRes).code).toBe('plugin_disabled');
    const resourcesRes = await instance.inject({
      method: 'GET',
      url: resourcesUrl(PLUGIN_ID, `path=render.js&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(resourcesRes.statusCode).toBe(503);
    expect(errorOf(resourcesRes).code).toBe('plugin_disabled');
    await db
      .update(pluginControl)
      .set({ killSwitchActive: false })
      .where(eq(pluginControl.id, 1));
  });

  it('answers 403 plugin_phase_off while the phase is below p2', async () => {
    const instance = app as FastifyInstance;
    await db.update(pluginControl).set({ phase: 'p1' }).where(eq(pluginControl.id, 1));
    const localeRes = await instance.inject({
      method: 'GET',
      url: localeUrl(PLUGIN_ID, `locale=id&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(localeRes.statusCode).toBe(403);
    expect(errorOf(localeRes).code).toBe('plugin_phase_off');
    const resourcesRes = await instance.inject({
      method: 'GET',
      url: resourcesUrl(PLUGIN_ID, `path=render.js&${guardQuery(VERSION, importedContentHash)}`),
      headers: authHeaders('good-session'),
    });
    expect(resourcesRes.statusCode).toBe(403);
    expect(errorOf(resourcesRes).code).toBe('plugin_phase_off');
    await db.update(pluginControl).set({ phase: 'p2' }).where(eq(pluginControl.id, 1));
  });
});
