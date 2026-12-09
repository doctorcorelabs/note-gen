// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Route tests for the AD-1213 post-confirm rollback (desain
// rollback pasca-confirm seksi 3 and 6, matriks R1-R16):
// confirm-activation moves the whole active package into
// previous_package and mirrors its version in previous_version;
// a post-confirm rollback restores that snapshot as the active
// package and consumes it, so a second rollback answers 409
// no_previous_version; a pre-confirm rollback still only
// discards the pending update and leaves the snapshot alone;
// a present but unparsable snapshot answers 500 internal_error
// instead of restoring a broken package; GET /api/plugins/installed
// exposes previousVersion and never the snapshot itself.
//
// Database tests run only when PLUGINS_LIFECYCLE_DATABASE_URL
// is set; they seed one user plus one plugin row per case
// directly (no import round trip) and exercise the routes
// through a standalone Fastify app with the frozen auth hooks
// (the plugins-package-entry-routes.spec.ts pattern). Example:
//   PLUGINS_LIFECYCLE_DATABASE_URL=<redacted>
//
// The suite is order-sensitive by design: the confirm test
// builds the snapshot the post-confirm rollback test then
// consumes, and the kill-switch test runs last and restores the
// switch off at the end.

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
import { auditEvents, createDb, pluginControl, pluginInstalls, pluginStorage, users, type Database, type PluginPackageSnapshot } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { parsePluginPackageSnapshot } from '../src/routes/plugins-import.js';
import {
  PLUGIN_CONFIRM_ACTIVATION_PATH,
  PLUGIN_ROLLBACK_PATH,
  PLUGIN_UNINSTALL_PATH,
  registerPluginLifecycleRoutes,
} from '../src/routes/plugins-lifecycle.js';
import { PLUGIN_INSTALLED_PATH, registerPluginHostInstallRoutes } from '../src/routes/plugins-host-install.js';

const TEST_DATABASE_URL = process.env['PLUGINS_LIFECYCLE_DATABASE_URL'];
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEST_ORIGIN = 'https://app.example.invalid';

const V1 = '1.0.0';
const V2 = '1.1.0';
const V3 = '1.2.0';
const HASH_V1 = 'a'.repeat(64);
const HASH_V2 = 'b'.repeat(64);
const HASH_V3 = 'c'.repeat(64);
const WRONG_HASH = '0'.repeat(64);
const ENTRY_V1 = "export function hello() { return 'hello v1'; }";
const ENTRY_V2 = "export function hello() { return 'hello v2'; }";
const ENTRY_V3 = "export function hello() { return 'hello v3'; }";

let userId = '';
let db: Database;
let closeDb: () => Promise<void>;
let app: FastifyInstance | undefined;

const USER_PRINCIPAL: SessionPrincipal = { userId: '', role: 'user', sessionId: 'good-session' };

const verifySession: VerifySessionFn = async ({ sessionId }) => {
  if (sessionId === 'good-session') return { ...USER_PRINCIPAL, userId };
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
  await registerPluginLifecycleRoutes(instance, { db: dbHandle });
  await registerPluginHostInstallRoutes(instance, { db: dbHandle });
  await instance.ready();
  app = instance;
  return instance;
}

function authHeaders(sessionId: string, extra: Record<string, string> = {}): Record<string, string> {
  // No JSON content type by default: bodiless POSTs (rollback,
  // uninstall) with a JSON content type and an empty body are
  // rejected by the body parser with 400 before the handler
  // runs. Calls with a JSON payload add it through extra.
  return {
    cookie: `notegen_session=${sessionId}`,
    origin: TEST_ORIGIN,
    'x-csrf-token': 'good-csrf',
    ...extra,
  };
}

function errorOf(response: LightMyRequestResponse): { code: string; details: Record<string, unknown> } {
  const body = response.json() as { ok: boolean; error: { code: string; details: Record<string, unknown> } };
  expect(body.ok).toBe(false);
  return body.error;
}

function rollbackUrl(pluginId: string): string {
  return PLUGIN_ROLLBACK_PATH.replace(':pluginId', pluginId);
}

function confirmUrl(pluginId: string): string {
  return PLUGIN_CONFIRM_ACTIVATION_PATH.replace(':pluginId', pluginId);
}

function manifestFor(pluginId: string, version: string): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: pluginId,
    name: `Lifecycle Plugin ${pluginId}`,
    version,
    entry: 'index.js',
    platforms: ['web'],
  };
}

function packageFor(pluginId: string, version: string, contentHash: string, entrySource: string): Record<string, unknown> {
  return {
    version,
    contentHash,
    manifest: manifestFor(pluginId, version),
    entrySource,
    locale: null,
    usage: null,
  };
}

function previousFor(pluginId: string, version: string, contentHash: string, entrySource: string): Record<string, unknown> {
  return {
    ...packageFor(pluginId, version, contentHash, entrySource),
    source: 'local',
  };
}

describe('parsePluginPackageSnapshot (shared validator, AD-1213)', () => {
  it('parses a staged pending shape without a source', () => {
    const parsed = parsePluginPackageSnapshot(packageFor('hello-plugin', V2, HASH_V2, ENTRY_V2));
    expect(parsed).toEqual({
      version: V2,
      contentHash: HASH_V2,
      source: null,
      manifest: manifestFor('hello-plugin', V2),
      entrySource: ENTRY_V2,
      locale: null,
      usage: null,
    });
  });

  it('parses a previous shape with a source', () => {
    const parsed = parsePluginPackageSnapshot(previousFor('hello-plugin', V1, HASH_V1, ENTRY_V1));
    expect(parsed).not.toBeNull();
    expect(parsed?.source).toBe('local');
    expect(parsed?.version).toBe(V1);
  });

  it('rejects a non-record value', () => {
    expect(parsePluginPackageSnapshot(null)).toBeNull();
    expect(parsePluginPackageSnapshot('1.0.0')).toBeNull();
    expect(parsePluginPackageSnapshot([V1])).toBeNull();
  });

  it('rejects a missing or non-string version or contentHash', () => {
    expect(parsePluginPackageSnapshot({ contentHash: HASH_V1, manifest: {} })).toBeNull();
    expect(parsePluginPackageSnapshot({ version: V1, manifest: {} })).toBeNull();
    expect(parsePluginPackageSnapshot({ version: 1, contentHash: HASH_V1, manifest: {} })).toBeNull();
  });

  it('rejects a non-record manifest and wrong-typed optional fields', () => {
    const base = packageFor('hello-plugin', V1, HASH_V1, ENTRY_V1);
    expect(parsePluginPackageSnapshot({ ...base, manifest: 'x' })).toBeNull();
    expect(parsePluginPackageSnapshot({ ...base, entrySource: 1 })).toBeNull();
    expect(parsePluginPackageSnapshot({ ...base, locale: 'en' })).toBeNull();
    expect(parsePluginPackageSnapshot({ ...base, usage: 1 })).toBeNull();
    expect(parsePluginPackageSnapshot({ ...base, source: 1 })).toBeNull();
  });

  it('rejects a shape missing an optional key, matching the E1 pending parser', () => {
    const base = packageFor('hello-plugin', V1, HASH_V1, ENTRY_V1);
    const { entrySource, ...withoutEntry } = base;
    void entrySource;
    expect(parsePluginPackageSnapshot(withoutEntry)).toBeNull();
  });
});

// No-database wiring checks: these run always, without a
// database. They prove the routes are registered, the auth hook
// runs before the kill-switch preHandler (401 without a
// session), and the routes fail closed with 503
// service_unavailable when no database is configured.
describe('plugin lifecycle without a database', () => {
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

  it('answers 401 without a session on rollback', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({ method: 'POST', url: rollbackUrl('hello-plugin') });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });

  it('answers 503 service_unavailable with a session and no database on rollback', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: rollbackUrl('hello-plugin'),
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });

  it('answers 503 service_unavailable with a session and no database on confirm-activation', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: confirmUrl('hello-plugin'),
      headers: authHeaders('good-session', { 'content-type': 'application/json' }),
      payload: { version: V2, expectedContentHash: HASH_V2 },
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });
});

describe.skipIf(TEST_DATABASE_URL === undefined)(
  'plugin lifecycle over live Postgres 17 (AD-1213)',
  () => {
    async function seedPlugin(
      pluginId: string,
      overrides: {
        version?: string;
        contentHash?: string;
        entrySource?: string | null;
        previousVersion?: string | null;
        previousPackage?: Record<string, unknown> | null;
        pendingActivation?: Record<string, unknown> | null;
      } = {},
    ): Promise<void> {
      const version = overrides.version ?? V1;
      const contentHash = overrides.contentHash ?? HASH_V1;
      await db.insert(pluginInstalls).values({
        userId,
        pluginId,
        version,
        contentHash,
        source: 'local',
        manifest: manifestFor(pluginId, version),
        entrySource: overrides.entrySource === undefined ? ENTRY_V1 : overrides.entrySource,
        locale: null,
        usage: null,
        previousVersion: overrides.previousVersion ?? null,
        // Test fixtures build plain objects; the column type is
        // the snapshot shape, so assert through it here.
        previousPackage: (overrides.previousPackage as PluginPackageSnapshot | null) ?? null,
        pendingActivation: overrides.pendingActivation ?? null,
      });
    }

    async function readRow(pluginId: string): Promise<{
      version: string;
      contentHash: string;
      source: string;
      entrySource: string | null;
      previousVersion: string | null;
      previousPackage: unknown;
      pendingActivation: unknown;
      installedAt: Date;
      updatedAt: Date;
    }> {
      const [row] = await db
        .select()
        .from(pluginInstalls)
        .where(and(eq(pluginInstalls.userId, userId), eq(pluginInstalls.pluginId, pluginId)))
        .limit(1);
      if (row === undefined) {
        throw new Error(`No plugin row for ${pluginId}`);
      }
      return {
        version: row.version,
        contentHash: row.contentHash,
        source: row.source,
        entrySource: row.entrySource,
        previousVersion: row.previousVersion,
        previousPackage: row.previousPackage,
        pendingActivation: row.pendingActivation,
        installedAt: row.installedAt,
        updatedAt: row.updatedAt,
      };
    }

    async function installedPlugins(instance: FastifyInstance): Promise<Array<Record<string, unknown>>> {
      const res = await instance.inject({
        method: 'GET',
        url: PLUGIN_INSTALLED_PATH,
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { ok: boolean; data: { plugins: Array<Record<string, unknown>> } };
      expect(body.ok).toBe(true);
      return body.data.plugins;
    }

    async function rollbackAudits(): Promise<Array<Record<string, unknown>>> {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.userId, userId),
            eq(auditEvents.eventType, 'plugin_rollback'),
          ),
        )
        .orderBy(asc(auditEvents.id));
      return rows.map((row) => (row.metadata ?? {}) as Record<string, unknown>);
    }

    async function confirmAudits(): Promise<Array<Record<string, unknown>>> {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.userId, userId),
            eq(auditEvents.eventType, 'plugin_activation_confirmed'),
          ),
        )
        .orderBy(asc(auditEvents.id));
      return rows.map((row) => (row.metadata ?? {}) as Record<string, unknown>);
    }

    async function uninstallAudits(): Promise<Array<Record<string, unknown>>> {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.userId, userId),
            eq(auditEvents.eventType, 'plugin_uninstalled'),
          ),
        )
        .orderBy(asc(auditEvents.id));
      return rows.map((row) => (row.metadata ?? {}) as Record<string, unknown>);
    }

    async function pluginRowExists(pluginId: string): Promise<boolean> {
      const rows = await db
        .select()
        .from(pluginInstalls)
        .where(and(eq(pluginInstalls.userId, userId), eq(pluginInstalls.pluginId, pluginId)))
        .limit(1);
      return rows.length > 0;
    }

    // One device-scope row (workspace_id '') and one
    // workspace-scope row, the two scopes E3-07 covers.
    async function seedStorage(pluginId: string): Promise<void> {
      await db.insert(pluginStorage).values([
        {
          userId,
          pluginId,
          scope: 'device',
          workspaceId: '',
          key: 'device-key',
          value: { kept: 'device' },
          revision: 1,
        },
        {
          userId,
          pluginId,
          scope: 'workspace',
          workspaceId: 'ws-removedata',
          key: 'workspace-key',
          value: { kept: 'workspace' },
          revision: 1,
        },
      ]);
    }

    async function storageRows(pluginId: string): Promise<Array<{ scope: string; key: string }>> {
      const rows = await db
        .select({ scope: pluginStorage.scope, key: pluginStorage.key })
        .from(pluginStorage)
        .where(
          and(
            eq(pluginStorage.userId, userId),
            eq(pluginStorage.pluginId, pluginId),
          ),
        )
        .orderBy(asc(pluginStorage.key));
      return rows;
    }

    function uninstallUrl(pluginId: string): string {
      return PLUGIN_UNINSTALL_PATH.replace(':pluginId', pluginId);
    }

    beforeAll(async () => {
      const url = TEST_DATABASE_URL as string;
      await ensureDatabaseExists(url);
      await runMigrations({ databaseUrl: url });
      const handle = createDb(url, { max: 5 });
      db = handle.db;
      closeDb = handle.close;
      const stamp = Date.now();
      const [user] = await db
        .insert(users)
        .values({ email: `lifecycle-user-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
        .returning({ id: users.id });
      userId = user.id;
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

    it('answers 404 for an unknown plugin on rollback', async () => {
      const instance = app as FastifyInstance;
      const res = await instance.inject({
        method: 'POST',
        url: rollbackUrl('missing-plugin'),
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(404);
      expect(errorOf(res).code).toBe('not_found');
    });

    it('confirm writes the whole active package into previous_package (R1)', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-confirm';
      await seedPlugin(pluginId, {
        pendingActivation: packageFor(pluginId, V2, HASH_V2, ENTRY_V2),
      });
      const res = await instance.inject({
        method: 'POST',
        url: confirmUrl(pluginId),
        headers: authHeaders('good-session', { 'content-type': 'application/json' }),
        payload: { version: V2, expectedContentHash: HASH_V2 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { ok: boolean; data: { pluginId: string; version: string; contentHash: string } };
      expect(body.data).toEqual({ pluginId, version: V2, contentHash: HASH_V2 });
      const row = await readRow(pluginId);
      expect(row.version).toBe(V2);
      expect(row.contentHash).toBe(HASH_V2);
      expect(row.entrySource).toBe(ENTRY_V2);
      expect(row.pendingActivation).toBeNull();
      expect(row.previousVersion).toBe(V1);
      expect(row.previousPackage).toEqual(previousFor(pluginId, V1, HASH_V1, ENTRY_V1));
      const audits = await confirmAudits();
      expect(audits).toContainEqual({ pluginId, version: V2, previousVersion: V1 });
      const plugins = await installedPlugins(instance);
      const listed = plugins.find((entry) => entry['pluginId'] === pluginId);
      expect(listed?.['previousVersion']).toBe(V1);
      expect(JSON.stringify(plugins)).not.toContain('previous_package');
      expect(JSON.stringify(plugins)).not.toContain('previousPackage');
    });

    it('post-confirm rollback restores the snapshot and a second rollback answers 409 (R2, R4)', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-confirm';
      const before = await readRow(pluginId);
      const res = await instance.inject({
        method: 'POST',
        url: rollbackUrl(pluginId),
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { ok: boolean; data: { pluginId: string; version: string; contentHash: string } };
      expect(body.data).toEqual({ pluginId, version: V1, contentHash: HASH_V1 });
      const row = await readRow(pluginId);
      expect(row.version).toBe(V1);
      expect(row.contentHash).toBe(HASH_V1);
      expect(row.entrySource).toBe(ENTRY_V1);
      expect(row.previousPackage).toBeNull();
      expect(row.previousVersion).toBeNull();
      expect(row.installedAt.getTime()).toBe(before.installedAt.getTime());
      expect(row.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime());
      const plugins = await installedPlugins(instance);
      expect(plugins.find((entry) => entry['pluginId'] === pluginId)?.['previousVersion']).toBeNull();
      const audits = await rollbackAudits();
      expect(audits).toContainEqual({
        pluginId,
        direction: 'post_confirm',
        fromVersion: V2,
        toVersion: V1,
        fromContentHash: HASH_V2,
        toContentHash: HASH_V1,
      });
      const again = await instance.inject({
        method: 'POST',
        url: rollbackUrl(pluginId),
        headers: authHeaders('good-session'),
      });
      expect(again.statusCode).toBe(409);
      expect(errorOf(again).code).toBe('revision_conflict');
      expect(errorOf(again).details).toEqual({ reason: 'no_previous_version' });
      const still = await readRow(pluginId);
      expect(still.version).toBe(V1);
    });

    it('two concurrent post-confirm rollbacks: one 200, one 409, exactly one post_confirm audit (R9)', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-race';
      await seedPlugin(pluginId, {
        version: V2,
        contentHash: HASH_V2,
        entrySource: ENTRY_V2,
        previousVersion: V1,
        previousPackage: previousFor(pluginId, V1, HASH_V1, ENTRY_V1),
      });
      const [first, second] = await Promise.all([
        instance.inject({
          method: 'POST',
          url: rollbackUrl(pluginId),
          headers: authHeaders('good-session'),
        }),
        instance.inject({
          method: 'POST',
          url: rollbackUrl(pluginId),
          headers: authHeaders('good-session'),
        }),
      ]);
      const codes = [first.statusCode, second.statusCode].sort();
      expect(codes).toEqual([200, 409]);
      const winner = first.statusCode === 200 ? first : second;
      const loser = first.statusCode === 409 ? first : second;
      const winnerBody = winner.json() as { ok: boolean; data: { version: string; contentHash: string } };
      expect(winnerBody.data).toEqual({ pluginId, version: V1, contentHash: HASH_V1 });
      expect(errorOf(loser).code).toBe('revision_conflict');
      expect(errorOf(loser).details).toEqual({ reason: 'no_previous_version' });
      const row = await readRow(pluginId);
      expect(row.version).toBe(V1);
      expect(row.contentHash).toBe(HASH_V1);
      expect(row.entrySource).toBe(ENTRY_V1);
      expect(row.previousPackage).toBeNull();
      expect(row.previousVersion).toBeNull();
      const audits = (await rollbackAudits()).filter(
        (entry) => entry['pluginId'] === pluginId && entry['direction'] === 'post_confirm',
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]).toEqual({
        pluginId,
        direction: 'post_confirm',
        fromVersion: V2,
        toVersion: V1,
        fromContentHash: HASH_V2,
        toContentHash: HASH_V1,
      });
    });

    it('rollback racing uninstall ends with no row and one of two legal (status, audit) pairs (T7, E3-26)', async () => {
      const instance = app as FastifyInstance;
      const observed = { rollbackFirst: 0, uninstallFirst: 0 };
      for (let attempt = 0; attempt < 5; attempt++) {
        const pluginId = `lc-t7-${attempt}`;
        await seedPlugin(pluginId, {
          version: V2,
          contentHash: HASH_V2,
          entrySource: ENTRY_V2,
          previousVersion: V1,
          previousPackage: previousFor(pluginId, V1, HASH_V1, ENTRY_V1),
        });
        const [rollbackRes, uninstallRes] = await Promise.all([
          instance.inject({
            method: 'POST',
            url: rollbackUrl(pluginId),
            headers: authHeaders('good-session'),
          }),
          instance.inject({
            method: 'DELETE',
            url: PLUGIN_UNINSTALL_PATH.replace(':pluginId', pluginId),
            headers: authHeaders('good-session'),
          }),
        ]);
        expect(await pluginRowExists(pluginId)).toBe(false);
        const rollbacks = (await rollbackAudits()).filter(
          (entry) => entry['pluginId'] === pluginId,
        );
        const uninstalls = (await uninstallAudits()).filter(
          (entry) => entry['pluginId'] === pluginId,
        );
        expect(uninstalls).toHaveLength(1);
        expect(uninstalls[0]).toEqual({ pluginId, removedData: false, removedStorageKeys: 0 });
        if (rollbackRes.statusCode === 200 && uninstallRes.statusCode === 200) {
          // Rollback won the row lock: it restored v1, then the
          // uninstall deleted the restored row.
          observed.rollbackFirst += 1;
          expect(rollbacks).toHaveLength(1);
          expect(rollbacks[0]).toEqual({
            pluginId,
            direction: 'post_confirm',
            fromVersion: V2,
            toVersion: V1,
            fromContentHash: HASH_V2,
            toContentHash: HASH_V1,
          });
        } else if (uninstallRes.statusCode === 200 && rollbackRes.statusCode === 404) {
          // Uninstall won the row lock: the rollback found no row.
          observed.uninstallFirst += 1;
          expect(errorOf(rollbackRes).code).toBe('not_found');
          expect(rollbacks).toHaveLength(0);
        } else {
          throw new Error(
            `T7 illegal pair: rollback ${rollbackRes.statusCode}, uninstall ${uninstallRes.statusCode}`,
          );
        }
      }
      expect(observed.rollbackFirst + observed.uninstallFirst).toBe(5);
    });

    it('confirm racing rollback ends in one of two legal terminal states (T8, E3-27)', async () => {
      const instance = app as FastifyInstance;
      const observed = { confirmFirst: 0, rollbackFirst: 0 };
      for (let attempt = 0; attempt < 5; attempt++) {
        const pluginId = `lc-confirm-race-${attempt}`;
        await seedPlugin(pluginId, {
          pendingActivation: packageFor(pluginId, V3, HASH_V3, ENTRY_V3),
        });
        const before = await readRow(pluginId);
        const [confirmRes, rollbackRes] = await Promise.all([
          instance.inject({
            method: 'POST',
            url: confirmUrl(pluginId),
            headers: authHeaders('good-session', { 'content-type': 'application/json' }),
            payload: { version: V3, expectedContentHash: HASH_V3 },
          }),
          instance.inject({
            method: 'POST',
            url: rollbackUrl(pluginId),
            headers: authHeaders('good-session'),
          }),
        ]);
        const row = await readRow(pluginId);
        expect(row.version).toBe(V1);
        expect(row.contentHash).toBe(HASH_V1);
        expect(row.previousPackage).toBeNull();
        expect(row.pendingActivation).toBeNull();
        expect(row.installedAt.getTime()).toBe(before.installedAt.getTime());
        const confirms = (await confirmAudits()).filter(
          (entry) => entry['pluginId'] === pluginId,
        );
        const rollbacks = (await rollbackAudits()).filter(
          (entry) => entry['pluginId'] === pluginId,
        );
        expect(rollbacks).toHaveLength(1);
        if (confirmRes.statusCode === 200 && rollbackRes.statusCode === 200) {
          // Confirm first, then a post-confirm rollback restores v1.
          observed.confirmFirst += 1;
          expect(confirms).toHaveLength(1);
          expect(confirms[0]).toEqual({ pluginId, version: V3, previousVersion: V1 });
          expect(rollbacks[0]).toEqual({
            pluginId,
            direction: 'post_confirm',
            fromVersion: V3,
            toVersion: V1,
            fromContentHash: HASH_V3,
            toContentHash: HASH_V1,
          });
        } else if (rollbackRes.statusCode === 200 && confirmRes.statusCode === 409) {
          // Rollback first (pre-confirm discards the pending
          // update), then confirm finds no pending activation.
          observed.rollbackFirst += 1;
          expect(errorOf(confirmRes).details).toEqual({ reason: 'no_pending_activation' });
          expect(confirms).toHaveLength(0);
          expect(rollbacks[0]).toEqual({
            pluginId,
            direction: 'pre_confirm',
            fromVersion: V1,
            toVersion: V1,
            fromContentHash: HASH_V1,
            toContentHash: HASH_V1,
          });
        } else {
          throw new Error(
            `T8 illegal pair: confirm ${confirmRes.statusCode}, rollback ${rollbackRes.statusCode}`,
          );
        }
      }
      expect(observed.confirmFirst + observed.rollbackFirst).toBe(5);
    });

    it('pre-confirm rollback discards pending and leaves the snapshot alone (R5)', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-two-step';
      await seedPlugin(pluginId, {
        version: V2,
        contentHash: HASH_V2,
        entrySource: ENTRY_V2,
        previousVersion: V1,
        previousPackage: previousFor(pluginId, V1, HASH_V1, ENTRY_V1),
        pendingActivation: packageFor(pluginId, V3, HASH_V3, ENTRY_V3),
      });
      const first = await instance.inject({
        method: 'POST',
        url: rollbackUrl(pluginId),
        headers: authHeaders('good-session'),
      });
      expect(first.statusCode).toBe(200);
      const firstBody = first.json() as { ok: boolean; data: { version: string; contentHash: string } };
      expect(firstBody.data).toEqual({ pluginId, version: V2, contentHash: HASH_V2 });
      const mid = await readRow(pluginId);
      expect(mid.pendingActivation).toBeNull();
      expect(mid.previousPackage).toEqual(previousFor(pluginId, V1, HASH_V1, ENTRY_V1));
      expect(mid.previousVersion).toBe(V1);
      const audits = await rollbackAudits();
      expect(audits).toContainEqual({
        pluginId,
        direction: 'pre_confirm',
        fromVersion: V2,
        toVersion: V2,
        fromContentHash: HASH_V2,
        toContentHash: HASH_V2,
      });
      const second = await instance.inject({
        method: 'POST',
        url: rollbackUrl(pluginId),
        headers: authHeaders('good-session'),
      });
      expect(second.statusCode).toBe(200);
      const secondBody = second.json() as { ok: boolean; data: { version: string; contentHash: string } };
      expect(secondBody.data).toEqual({ pluginId, version: V1, contentHash: HASH_V1 });
      const row = await readRow(pluginId);
      expect(row.previousPackage).toBeNull();
      expect(row.previousVersion).toBeNull();
    });

    it('pre-confirm rollback regression: pending discarded, confirm after it answers 409 (R7, T9)', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-pre';
      await seedPlugin(pluginId, {
        pendingActivation: packageFor(pluginId, V2, HASH_V2, ENTRY_V2),
      });
      const res = await instance.inject({
        method: 'POST',
        url: rollbackUrl(pluginId),
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { ok: boolean; data: { version: string; contentHash: string } };
      expect(body.data).toEqual({ pluginId, version: V1, contentHash: HASH_V1 });
      const row = await readRow(pluginId);
      expect(row.pendingActivation).toBeNull();
      expect(row.previousPackage).toBeNull();
      expect(row.previousVersion).toBeNull();
      const confirm = await instance.inject({
        method: 'POST',
        url: confirmUrl(pluginId),
        headers: authHeaders('good-session', { 'content-type': 'application/json' }),
        payload: { version: V2, expectedContentHash: HASH_V2 },
      });
      expect(confirm.statusCode).toBe(409);
      expect(errorOf(confirm).details).toEqual({ reason: 'no_pending_activation' });
    });

    it('confirm with a wrong hash answers 409 hash_mismatch and changes nothing', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-guards';
      await seedPlugin(pluginId, {
        pendingActivation: packageFor(pluginId, V2, HASH_V2, ENTRY_V2),
      });
      const res = await instance.inject({
        method: 'POST',
        url: confirmUrl(pluginId),
        headers: authHeaders('good-session', { 'content-type': 'application/json' }),
        payload: { version: V2, expectedContentHash: WRONG_HASH },
      });
      expect(res.statusCode).toBe(409);
      expect(errorOf(res).details).toEqual({ reason: 'hash_mismatch' });
      const row = await readRow(pluginId);
      expect(row.version).toBe(V1);
      expect(row.pendingActivation).toEqual(packageFor(pluginId, V2, HASH_V2, ENTRY_V2));
      expect(row.previousPackage).toBeNull();
    });

    it('a present but unparsable snapshot answers 500 and changes nothing', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-corrupt';
      await seedPlugin(pluginId, {
        version: V2,
        contentHash: HASH_V2,
        entrySource: ENTRY_V2,
        previousVersion: V1,
        previousPackage: { version: 1 } as unknown as Record<string, unknown>,
      });
      const res = await instance.inject({
        method: 'POST',
        url: rollbackUrl(pluginId),
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(500);
      expect(errorOf(res).code).toBe('internal_error');
      const row = await readRow(pluginId);
      expect(row.version).toBe(V2);
      expect(row.previousPackage).toEqual({ version: 1 });
    });

    it('uninstall deletes the row including its snapshot (R11)', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-uninstall';
      await seedPlugin(pluginId, {
        version: V2,
        contentHash: HASH_V2,
        entrySource: ENTRY_V2,
        previousVersion: V1,
        previousPackage: previousFor(pluginId, V1, HASH_V1, ENTRY_V1),
      });
      const res = await instance.inject({
        method: 'DELETE',
        url: PLUGIN_UNINSTALL_PATH.replace(':pluginId', pluginId),
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(200);
      const rows = await db
        .select()
        .from(pluginInstalls)
        .where(and(eq(pluginInstalls.userId, userId), eq(pluginInstalls.pluginId, pluginId)))
        .limit(1);
      expect(rows).toHaveLength(0);
      const plugins = await installedPlugins(instance);
      expect(plugins.some((entry) => entry['pluginId'] === pluginId)).toBe(false);
    });

    it('uninstall removeData deletes storage rows only when true (E3-07)', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-removedata';
      await seedPlugin(pluginId);
      await seedStorage(pluginId);
      expect(await storageRows(pluginId)).toHaveLength(2);

      // (a) removeData true: the install row and every storage
      // row in both scopes are gone, and the audit carries the
      // count of the deleted rows.
      const removed = await instance.inject({
        method: 'DELETE',
        url: uninstallUrl(pluginId),
        headers: authHeaders('good-session', { 'content-type': 'application/json' }),
        payload: { removeData: true },
      });
      expect(removed.statusCode).toBe(200);
      const removedBody = removed.json() as { ok: boolean; data: { pluginId: string; removedData: boolean } };
      expect(removedBody.data).toEqual({ pluginId, removedData: true });
      expect(await pluginRowExists(pluginId)).toBe(false);
      expect(await storageRows(pluginId)).toHaveLength(0);
      const removedAudits = (await uninstallAudits()).filter(
        (entry) => entry['pluginId'] === pluginId,
      );
      expect(removedAudits).toHaveLength(1);
      expect(removedAudits[0]).toEqual({ pluginId, removedData: true, removedStorageKeys: 2 });

      // (b) Reinstall the same plugin and seed storage again,
      // then uninstall with removeData false: the install row
      // is gone but the storage rows survive, and the audit
      // carries removedStorageKeys 0.
      await seedPlugin(pluginId);
      await seedStorage(pluginId);
      expect(await storageRows(pluginId)).toHaveLength(2);
      const kept = await instance.inject({
        method: 'DELETE',
        url: uninstallUrl(pluginId),
        headers: authHeaders('good-session', { 'content-type': 'application/json' }),
        payload: { removeData: false },
      });
      expect(kept.statusCode).toBe(200);
      const keptBody = kept.json() as { ok: boolean; data: { pluginId: string; removedData: boolean } };
      expect(keptBody.data).toEqual({ pluginId, removedData: false });
      expect(await pluginRowExists(pluginId)).toBe(false);
      expect(await storageRows(pluginId)).toHaveLength(2);
      const keptAudits = (await uninstallAudits()).filter(
        (entry) => entry['pluginId'] === pluginId,
      );
      expect(keptAudits).toHaveLength(2);
      expect(keptAudits[1]).toEqual({ pluginId, removedData: false, removedStorageKeys: 0 });

      // (c) removeData true with no storage rows at all: the
      // uninstall still succeeds and the audit carries 0.
      const emptyPluginId = 'lc-removedata-empty';
      await seedPlugin(emptyPluginId);
      expect(await storageRows(emptyPluginId)).toHaveLength(0);
      const empty = await instance.inject({
        method: 'DELETE',
        url: uninstallUrl(emptyPluginId),
        headers: authHeaders('good-session', { 'content-type': 'application/json' }),
        payload: { removeData: true },
      });
      expect(empty.statusCode).toBe(200);
      expect(await pluginRowExists(emptyPluginId)).toBe(false);
      const emptyAudits = (await uninstallAudits()).filter(
        (entry) => entry['pluginId'] === emptyPluginId,
      );
      expect(emptyAudits).toHaveLength(1);
      expect(emptyAudits[0]).toEqual({ pluginId: emptyPluginId, removedData: true, removedStorageKeys: 0 });
    });

    it('kill switch refuses a post-confirm rollback and the row is unchanged (R8)', async () => {
      const instance = app as FastifyInstance;
      const pluginId = 'lc-kill';
      await seedPlugin(pluginId, {
        version: V2,
        contentHash: HASH_V2,
        entrySource: ENTRY_V2,
        previousVersion: V1,
        previousPackage: previousFor(pluginId, V1, HASH_V1, ENTRY_V1),
      });
      await db
        .update(pluginControl)
        .set({ killSwitchActive: true })
        .where(eq(pluginControl.id, 1));
      try {
        const refused = await instance.inject({
          method: 'POST',
          url: rollbackUrl(pluginId),
          headers: authHeaders('good-session'),
        });
        expect(refused.statusCode).toBe(503);
        expect(errorOf(refused).code).toBe('plugin_disabled');
        const row = await readRow(pluginId);
        expect(row.version).toBe(V2);
        expect(row.previousPackage).toEqual(previousFor(pluginId, V1, HASH_V1, ENTRY_V1));
      } finally {
        await db
          .update(pluginControl)
          .set({ killSwitchActive: false })
          .where(eq(pluginControl.id, 1));
      }
      const res = await instance.inject({
        method: 'POST',
        url: rollbackUrl(pluginId),
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { ok: boolean; data: { version: string } };
      expect(body.data.version).toBe(V1);
    });
  },
);
