// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Route tests for the E3 plugin storage endpoints (desain E3
// seksi 2, draf AD-1217): GET/PUT/DELETE
// /api/plugins/{pluginId}/storage/{key} with the broker
// composite key parsed and canonicalized server-side, 1 MiB per
// value, 5 MiB total per plugin, at most 1000 keys per plugin,
// 503 plugin_disabled while the kill switch is active, and 403
// plugin_phase_off while the phase is below p2.
//
// Unit section (always runs, no database): the composite-key
// parser, the canonical-key builder, the phase helper, the
// quota constants, and the no-database wiring (401 without a
// session, 503 service_unavailable with a session and no
// database, a bad composite key still answering 503 because the
// kill-switch preHandler runs before the handler parses).
//
// Database tests run only when PLUGINS_STORAGE_DATABASE_URL is
// set; they seed users plus one workspace plus plugin rows and
// exercise the routes through a standalone Fastify app with
// the frozen auth hooks (the plugins-package-entry-routes.spec
// pattern). Example:
//   PLUGINS_STORAGE_DATABASE_URL=<redacted>
//
// The suite is order-sensitive by design: the kill-switch and
// phase tests run last and restore phase p2 with the switch off
// at the end, so a failure there cannot poison the other tests
// (the flip tests use their own plugin ids anyway).

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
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
  pluginInstalls,
  pluginStorage,
  users,
  workspaceMembers,
  workspaces,
  type Database,
} from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { createDrizzleWorkspaceIdentityResolver } from '../src/services/workspace/reconcile-index-pg.js';
import {
  canonicalStorageKey,
  isPhaseAtLeastP2,
  parseCompositeStorageKey,
  PLUGIN_STORAGE_PATH,
  registerPluginStorageRoutes,
  STORAGE_MAX_KEYS_PER_PLUGIN,
  STORAGE_PLUGIN_TOTAL_MAX_BYTES,
  STORAGE_PUT_BODY_LIMIT_BYTES,
  STORAGE_VALUE_MAX_BYTES,
} from '../src/routes/plugins-storage.js';

const TEST_DATABASE_URL = process.env['PLUGINS_STORAGE_DATABASE_URL'];
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEST_ORIGIN = 'https://app.example.invalid';
const PLUGIN_ID = 'storage-plugin';
const OTHER_PLUGIN_ID = 'other-plugin';
const VERSION = '1.0.0';
const CONTENT_HASH = 'a'.repeat(64);

let adminId = '';
let userId = '';
let otherUserId = '';
let workspaceId = '';
let db: Database;
let closeDb: () => Promise<void>;
let app: FastifyInstance | undefined;

const ADMIN_PRINCIPAL: SessionPrincipal = { userId: '', role: 'admin', sessionId: 'admin-session' };
const USER_PRINCIPAL: SessionPrincipal = { userId: '', role: 'user', sessionId: 'good-session' };
const OTHER_PRINCIPAL: SessionPrincipal = { userId: '', role: 'user', sessionId: 'other-session' };

const verifySession: VerifySessionFn = async ({ sessionId }) => {
  if (sessionId === 'admin-session') return { ...ADMIN_PRINCIPAL, userId: adminId };
  if (sessionId === 'good-session') return { ...USER_PRINCIPAL, userId: userId };
  if (sessionId === 'other-session') return { ...OTHER_PRINCIPAL, userId: otherUserId };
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
  await registerPluginStorageRoutes(instance, {
    db: dbHandle,
    resolveIdentity:
      dbHandle === null ? undefined : createDrizzleWorkspaceIdentityResolver(dbHandle),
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

function noBodyHeaders(sessionId: string): Record<string, string> {
  // Same as authHeaders without a content-type: a GET or DELETE
  // that carries application/json with an empty body makes
  // Fastify fail JSON parsing (400 invalid_json) before the
  // route handler runs.
  const headers = authHeaders(sessionId);
  delete headers['content-type'];
  return headers;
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

function storageUrl(pluginId: string, compositeKey: string): string {
  return PLUGIN_STORAGE_PATH.replace(':pluginId', pluginId).replace(
    ':key',
    encodeURIComponent(compositeKey),
  );
}

function deviceKey(pluginId: string, rawKey: string): string {
  return `device:${pluginId}:${rawKey}`;
}

function workspaceKey(opaqueWorkspaceId: string, pluginId: string, rawKey: string): string {
  return `workspace:${opaqueWorkspaceId}:${pluginId}:${rawKey}`;
}

describe('parseCompositeStorageKey', () => {
  it('parses a device key and keeps the raw key', () => {
    expect(parseCompositeStorageKey(PLUGIN_ID, deviceKey(PLUGIN_ID, 'theme'))).toEqual({
      scope: 'device',
      rawKey: 'theme',
    });
  });

  it('parses a workspace key and drops the opaque workspace segment', () => {
    expect(
      parseCompositeStorageKey(PLUGIN_ID, workspaceKey('ws-opaque-1', PLUGIN_ID, 'draft')),
    ).toEqual({ scope: 'workspace', rawKey: 'draft' });
  });

  it('accepts dots, dashes, and underscores in the raw key', () => {
    expect(parseCompositeStorageKey(PLUGIN_ID, deviceKey(PLUGIN_ID, 'a.b-c_d9'))).toEqual({
      scope: 'device',
      rawKey: 'a.b-c_d9',
    });
  });

  it('accepts a 128-character raw key', () => {
    const raw = `k${'a'.repeat(127)}`;
    expect(raw).toHaveLength(128);
    expect(parseCompositeStorageKey(PLUGIN_ID, deviceKey(PLUGIN_ID, raw)).rawKey).toBe(raw);
  });

  it('rejects a composite key whose pluginId differs from the path', () => {
    expect(() => parseCompositeStorageKey(PLUGIN_ID, deviceKey(OTHER_PLUGIN_ID, 'theme'))).toThrow(
      /not valid/,
    );
    expect(() =>
      parseCompositeStorageKey(PLUGIN_ID, workspaceKey('ws-1', OTHER_PLUGIN_ID, 'theme')),
    ).toThrow(/not valid/);
  });

  it('rejects a raw key that breaks the broker pattern', () => {
    for (const bad of ['', '.lead', '-lead', '_lead', 'has/slash', 'has space', 'has:colon']) {
      expect(() => parseCompositeStorageKey(PLUGIN_ID, deviceKey(PLUGIN_ID, bad))).toThrow(
        /not valid/,
      );
    }
    expect(() =>
      parseCompositeStorageKey(PLUGIN_ID, deviceKey(PLUGIN_ID, `k${'a'.repeat(128)}`)),
    ).toThrow(/not valid/);
  });

  it('rejects an unknown scope and a wrong segment count', () => {
    for (const bad of [
      `user:${PLUGIN_ID}:theme`,
      `device:theme`,
      `device:${PLUGIN_ID}:a:b`,
      `workspace:ws-1:${PLUGIN_ID}`,
      `workspace:ws-1:${PLUGIN_ID}:a:b`,
      'theme',
    ]) {
      expect(() => parseCompositeStorageKey(PLUGIN_ID, bad)).toThrow(/not valid/);
    }
  });
});

describe('canonicalStorageKey', () => {
  it('rebuilds the device key from the path pluginId', () => {
    expect(canonicalStorageKey(PLUGIN_ID, 'device', '', 'theme')).toBe(deviceKey(PLUGIN_ID, 'theme'));
  });

  it('rebuilds the workspace key with the session workspace UUID, not the opaque id', () => {
    expect(canonicalStorageKey(PLUGIN_ID, 'workspace', '11111111-1111-4111-8111-111111111111', 'draft')).toBe(
      `workspace:11111111-1111-4111-8111-111111111111:${PLUGIN_ID}:draft`,
    );
  });
});

describe('isPhaseAtLeastP2 and storage limits', () => {
  it('treats off and p1 as below p2, p2 and p3 as at least p2, and unknown phases as closed', () => {
    expect(isPhaseAtLeastP2('off')).toBe(false);
    expect(isPhaseAtLeastP2('p1')).toBe(false);
    expect(isPhaseAtLeastP2('p2')).toBe(true);
    expect(isPhaseAtLeastP2('p3')).toBe(true);
    expect(isPhaseAtLeastP2('')).toBe(false);
    expect(isPhaseAtLeastP2('P2')).toBe(false);
  });

  it('pins the quota constants to the design values', () => {
    expect(STORAGE_VALUE_MAX_BYTES).toBe(1024 * 1024);
    expect(STORAGE_PLUGIN_TOTAL_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(STORAGE_MAX_KEYS_PER_PLUGIN).toBe(1000);
    expect(STORAGE_PUT_BODY_LIMIT_BYTES).toBe(2 * 1024 * 1024);
  });
});

// No-database wiring checks: these run always, without a
// database. They prove the routes are registered, the auth hook
// runs before the kill-switch preHandler (401 without a
// session), and the routes fail closed with 503
// service_unavailable when no database is configured. A bad
// composite key still answers 503 here, because the preHandler
// runs before the handler parses the key.
describe('plugin storage without a database', () => {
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

  it('answers 401 without a session on all three methods', async () => {
    const instance = noDbApp as FastifyInstance;
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const res = await instance.inject({
        method,
        url: storageUrl(PLUGIN_ID, deviceKey(PLUGIN_ID, 'theme')),
        payload: method === 'PUT' ? { value: 'dark' } : undefined,
      });
      expect(res.statusCode).toBe(401);
      expect(errorOf(res).code).toBe('unauthenticated');
    }
  });

  it('answers 503 service_unavailable with a session and no database', async () => {
    const instance = noDbApp as FastifyInstance;
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const res = await instance.inject({
        method,
        url: storageUrl(PLUGIN_ID, deviceKey(PLUGIN_ID, 'theme')),
        headers: method === 'PUT' ? authHeaders('good-session') : noBodyHeaders('good-session'),
        payload: method === 'PUT' ? { value: 'dark' } : undefined,
      });
      expect(res.statusCode).toBe(503);
      expect(errorOf(res).code).toBe('service_unavailable');
    }
  });

  it('answers 503 before parsing a bad composite key when there is no database', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: storageUrl(PLUGIN_ID, `device:${OTHER_PLUGIN_ID}:theme`),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });
});

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'plugin storage over live Postgres 17 (E3, AD-1217)',
  () => {
    async function seedPlugin(
      pluginId: string,
      ownerId: string,
      overrides: { version?: string; contentHash?: string } = {},
    ): Promise<void> {
      await db.insert(pluginInstalls).values({
        userId: ownerId,
        pluginId,
        version: overrides.version ?? VERSION,
        contentHash: overrides.contentHash ?? CONTENT_HASH,
        source: 'local',
        manifest: {
          manifestVersion: 1,
          id: pluginId,
          name: 'Storage Plugin',
          version: overrides.version ?? VERSION,
          platforms: ['web'],
        },
        entrySource: null,
        locale: null,
        usage: null,
        previousVersion: null,
        pendingActivation: null,
      });
    }

    async function setControl(phase: string, killSwitchActive: boolean): Promise<void> {
      await db
        .update(pluginControl)
        .set({ phase, killSwitchActive })
        .where(eq(pluginControl.id, 1));
    }

    async function storageRows(
      pluginId: string,
      ownerId: string,
    ): Promise<Array<{ scope: string; workspaceId: string; key: string; revision: number }>> {
      return db
        .select({
          scope: pluginStorage.scope,
          workspaceId: pluginStorage.workspaceId,
          key: pluginStorage.key,
          revision: pluginStorage.revision,
        })
        .from(pluginStorage)
        .where(
          and(eq(pluginStorage.userId, ownerId), eq(pluginStorage.pluginId, pluginId)),
        )
        .orderBy(asc(pluginStorage.key));
    }

    async function auditRows(
      eventType: string,
      ownerId: string,
    ): Promise<Array<Record<string, unknown>>> {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(
          and(eq(auditEvents.userId, ownerId), eq(auditEvents.eventType, eventType)),
        )
        .orderBy(asc(auditEvents.id));
      return rows.map((row) => (row.metadata ?? {}) as Record<string, unknown>);
    }

    async function putKey(
      pluginId: string,
      compositeKey: string,
      body: unknown,
      session = 'good-session',
    ): Promise<LightMyRequestResponse> {
      const instance = app as FastifyInstance;
      return instance.inject({
        method: 'PUT',
        url: storageUrl(pluginId, compositeKey),
        headers: authHeaders(session),
        payload: body as Record<string, unknown>,
      });
    }

    async function getKey(
      pluginId: string,
      compositeKey: string,
      session = 'good-session',
    ): Promise<LightMyRequestResponse> {
      const instance = app as FastifyInstance;
      return instance.inject({
        method: 'GET',
        url: storageUrl(pluginId, compositeKey),
        headers: noBodyHeaders(session),
      });
    }

    async function deleteKey(
      pluginId: string,
      compositeKey: string,
      session = 'good-session',
    ): Promise<LightMyRequestResponse> {
      const instance = app as FastifyInstance;
      return instance.inject({
        method: 'DELETE',
        url: storageUrl(pluginId, compositeKey),
        headers: noBodyHeaders(session),
      });
    }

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
        .values({ email: `storage-admin-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
        .returning({ id: users.id });
      const [user] = await db
        .insert(users)
        .values({ email: `storage-user-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
        .returning({ id: users.id });
      const [other] = await db
        .insert(users)
        .values({ email: `storage-other-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
        .returning({ id: users.id });
      adminId = admin.id;
      userId = user.id;
      otherUserId = other.id;
      const [workspace] = await db
        .insert(workspaces)
        .values({ ownerUserId: userId, name: 'storage-test', config: {} })
        .returning({ id: workspaces.id });
      workspaceId = workspace.id;
      await db.insert(workspaceMembers).values({
        workspaceId,
        userId,
        role: 'owner',
      });
      await db
        .insert(pluginControl)
        .values({ id: 1, phase: 'p2', killSwitchActive: false })
        .onConflictDoNothing();
      await setControl('p2', false);
      await seedPlugin(PLUGIN_ID, userId);
      await seedPlugin(OTHER_PLUGIN_ID, userId);
      await setup(db);
    }, 120_000);

    afterAll(async () => {
      if (app !== undefined) {
        await app.close();
        app = undefined;
      }
      if (closeDb !== undefined) {
        await closeDb();
      }
    });

    it('runs the CRUD round-trip with revision 1 then 2 (E3-01)', async () => {
      const key = deviceKey(PLUGIN_ID, 'theme');
      const created = await putKey(PLUGIN_ID, key, { value: { mode: 'dark', level: 2 } });
      expect(created.statusCode).toBe(200);
      expect(dataOf(created)).toEqual({
        pluginId: PLUGIN_ID,
        key,
        scope: 'device',
        revision: 1,
      });
      const read = await getKey(PLUGIN_ID, key);
      expect(read.statusCode).toBe(200);
      expect(dataOf(read)).toEqual({
        found: true,
        value: { mode: 'dark', level: 2 },
        revision: 1,
      });
      const updated = await putKey(PLUGIN_ID, key, { value: { mode: 'light', level: 3 } });
      expect(updated.statusCode).toBe(200);
      expect(dataOf(updated)).toEqual({
        pluginId: PLUGIN_ID,
        key,
        scope: 'device',
        revision: 2,
      });
      const reread = await getKey(PLUGIN_ID, key);
      expect(dataOf(reread)).toEqual({
        found: true,
        value: { mode: 'light', level: 3 },
        revision: 2,
      });
      const removed = await deleteKey(PLUGIN_ID, key);
      expect(removed.statusCode).toBe(200);
      expect(dataOf(removed)).toEqual({ pluginId: PLUGIN_ID, key, removed: true });
      const gone = await getKey(PLUGIN_ID, key);
      expect(gone.statusCode).toBe(200);
      expect(dataOf(gone)).toEqual({ found: false });
      const removedAgain = await deleteKey(PLUGIN_ID, key);
      expect(dataOf(removedAgain)).toEqual({ pluginId: PLUGIN_ID, key, removed: false });
      const audits = await auditRows('plugin_storage_removed', userId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toEqual({ pluginId: PLUGIN_ID, scope: 'device', key });
      expect(JSON.stringify(audits[0])).not.toContain('light');
    });

    it('stores a JSON null value and returns it as found', async () => {
      const key = deviceKey(PLUGIN_ID, 'nullable');
      const created = await putKey(PLUGIN_ID, key, { value: null });
      expect(created.statusCode).toBe(200);
      const read = await getKey(PLUGIN_ID, key);
      expect(dataOf(read)).toEqual({ found: true, value: null, revision: 1 });
      await deleteKey(PLUGIN_ID, key);
    });

    it('answers 404 for an uninstalled plugin and for another user (E3-02)', async () => {
      const key = deviceKey(PLUGIN_ID, 'theme');
      const missingGet = await getKey('missing-plugin', deviceKey('missing-plugin', 'theme'));
      expect(missingGet.statusCode).toBe(404);
      expect(errorOf(missingGet).code).toBe('not_found');
      const missingPut = await putKey('missing-plugin', deviceKey('missing-plugin', 'theme'), {
        value: 1,
      });
      expect(missingPut.statusCode).toBe(404);
      const missingDelete = await deleteKey('missing-plugin', deviceKey('missing-plugin', 'theme'));
      expect(missingDelete.statusCode).toBe(404);
      const otherGet = await getKey(PLUGIN_ID, key, 'other-session');
      expect(otherGet.statusCode).toBe(404);
      expect(errorOf(otherGet).code).toBe('not_found');
      const otherPut = await putKey(PLUGIN_ID, key, { value: 1 }, 'other-session');
      expect(otherPut.statusCode).toBe(404);
      expect(await storageRows(PLUGIN_ID, otherUserId)).toEqual([]);
    });

    it('rejects a composite key naming another plugin with 400 (E3-02)', async () => {
      const res = await putKey(PLUGIN_ID, deviceKey(OTHER_PLUGIN_ID, 'theme'), { value: 1 });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe('validation_failed');
      expect(errorOf(res).details['field']).toBe('key');
      const read = await getKey(PLUGIN_ID, deviceKey(OTHER_PLUGIN_ID, 'theme'));
      expect(read.statusCode).toBe(400);
      expect(errorOf(read).code).toBe('validation_failed');
    });

    it('rejects a mismatched body pluginId or key and a missing value with 400', async () => {
      const key = deviceKey(PLUGIN_ID, 'theme');
      const wrongPlugin = await putKey(PLUGIN_ID, key, {
        pluginId: OTHER_PLUGIN_ID,
        key,
        value: 1,
      });
      expect(wrongPlugin.statusCode).toBe(400);
      expect(errorOf(wrongPlugin).details['field']).toBe('pluginId');
      const wrongKey = await putKey(PLUGIN_ID, key, {
        pluginId: PLUGIN_ID,
        key: deviceKey(PLUGIN_ID, 'other'),
        value: 1,
      });
      expect(wrongKey.statusCode).toBe(400);
      expect(errorOf(wrongKey).details['field']).toBe('key');
      const noValue = await putKey(PLUGIN_ID, key, {});
      expect(noValue.statusCode).toBe(400);
      expect(errorOf(noValue).details['field']).toBe('value');
      const matchingEcho = await putKey(PLUGIN_ID, key, {
        pluginId: PLUGIN_ID,
        key,
        value: 'echo-ok',
      });
      expect(matchingEcho.statusCode).toBe(200);
      await deleteKey(PLUGIN_ID, key);
    });

    it('rejects a non-finite JSON number with 400', async () => {
      const instance = app as FastifyInstance;
      const res = await instance.inject({
        method: 'PUT',
        url: storageUrl(PLUGIN_ID, deviceKey(PLUGIN_ID, 'theme')),
        headers: authHeaders('good-session'),
        payload: '{"value":1e999}',
      });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe('validation_failed');
    });

    it('canonicalizes the workspace id from the session identity (E3-05)', async () => {
      const first = await putKey(
        PLUGIN_ID,
        workspaceKey('ws-opaque-alpha', PLUGIN_ID, 'draft'),
        { value: 'from-alpha' },
      );
      expect(first.statusCode).toBe(200);
      expect(dataOf(first)).toEqual({
        pluginId: PLUGIN_ID,
        key: `workspace:${workspaceId}:${PLUGIN_ID}:draft`,
        scope: 'workspace',
        revision: 1,
      });
      const second = await getKey(PLUGIN_ID, workspaceKey('ws-opaque-beta', PLUGIN_ID, 'draft'));
      expect(second.statusCode).toBe(200);
      expect(dataOf(second)).toEqual({ found: true, value: 'from-alpha', revision: 1 });
      const rows = await storageRows(PLUGIN_ID, userId);
      const draftRows = rows.filter((row) => row.key === 'draft');
      expect(draftRows).toHaveLength(1);
      expect(draftRows[0]).toEqual({
        scope: 'workspace',
        workspaceId,
        key: 'draft',
        revision: 1,
      });
      expect(JSON.stringify(rows)).not.toContain('ws-opaque-alpha');
      expect(JSON.stringify(rows)).not.toContain('ws-opaque-beta');
      await deleteKey(PLUGIN_ID, workspaceKey('ws-opaque-gamma', PLUGIN_ID, 'draft'));
    });

    it('enforces the 1 MiB per-value cap on the canonical jsonb size (E3-03)', async () => {
      const atLimit = 'a'.repeat(1024 * 1024 - 2);
      const ok = await putKey(PLUGIN_ID, deviceKey(PLUGIN_ID, 'at-limit'), { value: atLimit });
      expect(ok.statusCode).toBe(200);
      const over = 'a'.repeat(1024 * 1024 - 1);
      const refused = await putKey(PLUGIN_ID, deviceKey(PLUGIN_ID, 'over-limit'), { value: over });
      expect(refused.statusCode).toBe(413);
      expect(errorOf(refused).code).toBe('payload_too_large');
      expect(errorOf(refused).details['pluginError']).toBe('QuotaExceeded');
      expect(dataOf(await getKey(PLUGIN_ID, deviceKey(PLUGIN_ID, 'over-limit')))).toEqual({
        found: false,
      });
      const audits = await auditRows('plugin_storage_quota_exceeded', userId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toEqual({
        pluginId: PLUGIN_ID,
        scope: 'device',
        key: deviceKey(PLUGIN_ID, 'over-limit'),
        attemptedBytes: 1024 * 1024 + 1,
      });
      await deleteKey(PLUGIN_ID, deviceKey(PLUGIN_ID, 'at-limit'));
    });

    it('enforces the 5 MiB per-plugin total with an update delta (E3-03)', async () => {
      const quotaPlugin = 'quota-plugin';
      await seedPlugin(quotaPlugin, userId);
      const oneMib = 'a'.repeat(1024 * 1024 - 2);
      for (let i = 0; i < 5; i += 1) {
        const res = await putKey(quotaPlugin, deviceKey(quotaPlugin, `big-${i}`), {
          value: oneMib,
        });
        expect(res.statusCode).toBe(200);
      }
      const sixth = await putKey(quotaPlugin, deviceKey(quotaPlugin, 'big-5'), {
        value: 'small',
      });
      expect(sixth.statusCode).toBe(413);
      expect(errorOf(sixth).code).toBe('payload_too_large');
      expect(await storageRows(quotaPlugin, userId)).toHaveLength(5);
      const shrink = await putKey(quotaPlugin, deviceKey(quotaPlugin, 'big-0'), {
        value: 'small',
      });
      expect(shrink.statusCode).toBe(200);
      const afterShrink = await putKey(quotaPlugin, deviceKey(quotaPlugin, 'big-5'), {
        value: 'small',
      });
      expect(afterShrink.statusCode).toBe(200);
      expect(await storageRows(quotaPlugin, userId)).toHaveLength(6);
    });

    it('enforces the 1000-key limit with 409 key_limit (E3-04)', async () => {
      const limitPlugin = 'limit-plugin';
      await seedPlugin(limitPlugin, userId);
      const values = Array.from({ length: 999 }, (_item, i) => ({
        userId,
        pluginId: limitPlugin,
        scope: 'device',
        workspaceId: '',
        key: `seed-${i}`,
        value: i,
        revision: 1,
      }));
      await db.insert(pluginStorage).values(values);
      const thousandth = await putKey(limitPlugin, deviceKey(limitPlugin, 'seed-999'), {
        value: 999,
      });
      expect(thousandth.statusCode).toBe(200);
      const overflow = await putKey(limitPlugin, deviceKey(limitPlugin, 'seed-1000'), {
        value: 1000,
      });
      expect(overflow.statusCode).toBe(409);
      expect(errorOf(overflow).code).toBe('key_limit');
      expect(errorOf(overflow).details['reason']).toBe('key_limit');
      expect(await storageRows(limitPlugin, userId)).toHaveLength(1000);
      const update = await putKey(limitPlugin, deviceKey(limitPlugin, 'seed-0'), { value: -1 });
      expect(update.statusCode).toBe(200);
    });

    it('serializes two concurrent PUTs on the same key (E3-01 race)', async () => {
      const key = deviceKey(PLUGIN_ID, 'race');
      const [first, second] = await Promise.all([
        putKey(PLUGIN_ID, key, { value: 'one' }),
        putKey(PLUGIN_ID, key, { value: 'two' }),
      ]);
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      const read = await getKey(PLUGIN_ID, key);
      const data = dataOf(read) as { found: boolean; value: unknown; revision: number };
      expect(data.found).toBe(true);
      expect(data.revision).toBe(2);
      expect(['one', 'two']).toContain(data.value);
      expect((await storageRows(PLUGIN_ID, userId)).filter((row) => row.key === 'race')).toHaveLength(1);
      await deleteKey(PLUGIN_ID, key);
    });

    it('answers 403 below p2 and 503 while the kill switch is active (E3-08)', async () => {
      const key = deviceKey(PLUGIN_ID, 'theme');
      try {
        await setControl('p1', false);
        for (const method of ['GET', 'PUT', 'DELETE'] as const) {
          const instance = app as FastifyInstance;
          const res = await instance.inject({
            method,
            url: storageUrl(PLUGIN_ID, key),
            headers: method === 'PUT' ? authHeaders('good-session') : noBodyHeaders('good-session'),
            payload: method === 'PUT' ? { value: 1 } : undefined,
          });
          expect(res.statusCode).toBe(403);
          expect(errorOf(res).code).toBe('plugin_phase_off');
        }
        await setControl('p2', true);
        for (const method of ['GET', 'PUT', 'DELETE'] as const) {
          const instance = app as FastifyInstance;
          const res = await instance.inject({
            method,
            url: storageUrl(PLUGIN_ID, key),
            headers: method === 'PUT' ? authHeaders('good-session') : noBodyHeaders('good-session'),
            payload: method === 'PUT' ? { value: 1 } : undefined,
          });
          expect(res.statusCode).toBe(503);
          expect(errorOf(res).code).toBe('plugin_disabled');
        }
      } finally {
        await setControl('p2', false);
      }
      const read = await getKey(PLUGIN_ID, key);
      expect(read.statusCode).toBe(200);
    });
  },
);
