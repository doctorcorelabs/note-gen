// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Route tests for the E1 kill switch (AD-1207, desain E1 seksi
// 4.2.2-4.2.3 and 3.2.4 butir 4, langkah (g)): the admin flip
// endpoint, the mutation preHandler, and the Jalan A
// disable-only exception on PUT /api/plugins/host-state.
//
// Database tests run only when PLUGINS_KILL_SWITCH_DATABASE_URL
// is set; they seed one admin plus one regular user in that
// database, run migrations, and exercise the routes through a
// standalone Fastify app with the frozen auth hooks (the
// plugins-validate-package-routes.spec.ts pattern). Example:
//   PLUGINS_KILL_SWITCH_DATABASE_URL=<redacted>
//
// The suite is order-sensitive by design: the kill switch is
// one global row, so the flip-on tests run before the flip-off
// test, and the disable-only PUT runs while the switch is on.
// Each test asserts the response it owns; no test depends on a
// flip another test performed except through the documented
// switch-on state in the middle of the file.

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { desc, eq } from 'drizzle-orm';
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
import { auditEvents, createDb, pluginControl, pluginHostState, pluginInstalls, users, type Database } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  PLUGIN_KILL_SWITCH_PATH,
  registerPluginKillSwitchRoutes,
} from '../src/routes/plugins-kill-switch.js';
import {
  PLUGIN_HOST_STATE_PATH,
  PLUGIN_INSTALLED_PATH,
  registerPluginHostInstallRoutes,
} from '../src/routes/plugins-host-install.js';
import {
  PLUGIN_HOST_STATE_WRITE_PATH,
  registerPluginHostStateWriteRoutes,
} from '../src/routes/plugins-host-state-write.js';
import {
  PLUGIN_IMPORT_PATH,
  registerPluginImportRoutes,
} from '../src/routes/plugins-import.js';
import {
  PLUGIN_CONFIRM_ACTIVATION_PATH,
  PLUGIN_ROLLBACK_PATH,
  PLUGIN_UNINSTALL_PATH,
  registerPluginLifecycleRoutes,
} from '../src/routes/plugins-lifecycle.js';

const TEST_DATABASE_URL = process.env['PLUGINS_KILL_SWITCH_DATABASE_URL'];
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEST_ORIGIN = 'https://app.example.invalid';
const WORKSPACE_ID = 'ws-1';
const PLUGIN_ID = 'hello-plugin';

let adminId = '';
let userId = '';
let db: Database;
let closeDb: () => Promise<void>;
let app: FastifyInstance | undefined;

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
  await registerPluginKillSwitchRoutes(instance, { db: dbHandle });
  await registerPluginHostInstallRoutes(instance, { db: dbHandle });
  await registerPluginHostStateWriteRoutes(instance, { db: dbHandle });
  await registerPluginImportRoutes(instance, { db: dbHandle });
  await registerPluginLifecycleRoutes(instance, { db: dbHandle });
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

function nextStateWith(enablement: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    revision: 5,
    workspaces: {
      [WORKSPACE_ID]: {
        [PLUGIN_ID]: { enablement, permissions: {}, settings: {} },
      },
    },
  };
}

// No-database wiring checks: these run always, without a
// database. They prove the routes are registered, the auth hook
// runs before the kill-switch preHandler (401 without a
// session), the admin role is enforced before any store access
// (403 for a non-admin), and every route fails closed with 503
// service_unavailable when no database is configured. They do
// not prove the switch itself: that needs the database tests
// below.
describe('plugin kill switch without a database', () => {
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

  it('answers 401 without a session on the admin route', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_KILL_SWITCH_PATH,
      payload: { active: true },
    });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });

  it('answers 403 for a non-admin before touching the database', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_KILL_SWITCH_PATH,
      headers: authHeaders('good-session'),
      payload: { active: true },
    });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe('forbidden');
  });

  it('answers 503 service_unavailable for the admin flip with no database', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_KILL_SWITCH_PATH,
      headers: authHeaders('admin-session'),
      payload: { active: true },
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });

  it('answers 503 service_unavailable on a mutation with no database', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_IMPORT_PATH,
      headers: authHeaders('good-session'),
      payload: {},
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });

  it('answers 503 service_unavailable on a read with no database', async () => {
    const instance = noDbApp as FastifyInstance;
    const res = await instance.inject({
      method: 'GET',
      url: `${PLUGIN_HOST_STATE_PATH}?workspaceId=${WORKSPACE_ID}`,
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });
});

describe.skipIf(TEST_DATABASE_URL === undefined)('POST /api/admin/plugins/kill-switch (AD-1207 langkah (g))', () => {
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
      .values({ email: `kill-switch-admin-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    const [user] = await db
      .insert(users)
      .values({ email: `kill-switch-user-${stamp}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    adminId = admin.id;
    userId = user.id;
    await setup(db);
  }, 120_000);

  afterAll(async () => {
    if (app !== undefined) {
      await app.close();
      app = undefined;
    }
    await closeDb();
  });

  it('answers 401 without a session', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_KILL_SWITCH_PATH,
      payload: { active: true },
    });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });

  it('answers 403 for a non-admin', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_KILL_SWITCH_PATH,
      headers: authHeaders('good-session'),
      payload: { active: true },
    });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe('forbidden');
  });

  it('answers 400 for a non-boolean active and for an extra field', async () => {
    const instance = app as FastifyInstance;
    const badType = await instance.inject({
      method: 'POST',
      url: PLUGIN_KILL_SWITCH_PATH,
      headers: authHeaders('admin-session'),
      payload: { active: 'yes' },
    });
    expect(badType.statusCode).toBe(400);
    expect(errorOf(badType).code).toBe('validation_failed');
    const extra = await instance.inject({
      method: 'POST',
      url: PLUGIN_KILL_SWITCH_PATH,
      headers: authHeaders('admin-session'),
      payload: { active: true, phase: 'p1' },
    });
    expect(extra.statusCode).toBe(400);
    expect(errorOf(extra).code).toBe('validation_failed');
  });

  it('flips the switch on, creates the control row, and audits the flip', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_KILL_SWITCH_PATH,
      headers: authHeaders('admin-session'),
      payload: { active: true },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; data: { active: boolean; updatedAt: number } };
    expect(body).toEqual({
      ok: true,
      data: { active: true, updatedAt: expect.any(Number) },
    });
    const [control] = await db.select().from(pluginControl).where(eq(pluginControl.id, 1)).limit(1);
    expect(control.killSwitchActive).toBe(true);
    expect(control.phase).toBe('off');
    expect(control.updatedBy).toBe(adminId);
    const [event] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.eventType, 'plugin_kill_switch_changed'))
      .orderBy(desc(auditEvents.id))
      .limit(1);
    expect(event).toBeDefined();
    expect(event.actorUserId).toBe(adminId);
    expect(event.metadata).toEqual({ active: true, updatedBy: adminId });
  });

  it('answers 503 plugin_disabled on the four mutations while the switch is on', async () => {
    const instance = app as FastifyInstance;
    const cases: Array<{ method: 'POST' | 'DELETE'; url: string; payload?: Record<string, unknown> }> = [
      { method: 'POST', url: PLUGIN_IMPORT_PATH, payload: {} },
      { method: 'POST', url: PLUGIN_ROLLBACK_PATH.replace(':pluginId', PLUGIN_ID), payload: {} },
      {
        method: 'POST',
        url: PLUGIN_CONFIRM_ACTIVATION_PATH.replace(':pluginId', PLUGIN_ID),
        payload: { version: '1.0.0', expectedContentHash: 'abc' },
      },
      { method: 'DELETE', url: PLUGIN_UNINSTALL_PATH.replace(':pluginId', PLUGIN_ID), payload: { removeData: false } },
    ];
    for (const request of cases) {
      const res = await instance.inject({
        method: request.method,
        url: request.url,
        headers: authHeaders('good-session'),
        payload: request.payload,
      });
      expect(res.statusCode).toBe(503);
      expect(errorOf(res).code).toBe('plugin_disabled');
    }
  });

  it('still answers the two read routes while the switch is on', async () => {
    const instance = app as FastifyInstance;
    const state = await instance.inject({
      method: 'GET',
      url: `${PLUGIN_HOST_STATE_PATH}?workspaceId=${WORKSPACE_ID}`,
      headers: authHeaders('good-session'),
    });
    expect(state.statusCode).toBe(200);
    const stateBody = state.json() as { ok: boolean; data: { killSwitchActive: boolean } };
    expect(stateBody.data.killSwitchActive).toBe(true);
    const installed = await instance.inject({
      method: 'GET',
      url: PLUGIN_INSTALLED_PATH,
      headers: authHeaders('good-session'),
    });
    expect(installed.statusCode).toBe(200);
  });

  it('lets a disable-only PUT through while the switch is on, and refuses an enabling PUT', async () => {
    const instance = app as FastifyInstance;
    await db.insert(pluginInstalls).values({
      userId,
      pluginId: PLUGIN_ID,
      version: '1.0.0',
      contentHash: 'abc',
      source: 'local',
      manifest: { id: PLUGIN_ID, name: 'Hello', version: '1.0.0' },
    });
    await db.insert(pluginHostState).values({
      userId,
      workspaceId: WORKSPACE_ID,
      revision: 1,
      state: { [PLUGIN_ID]: { enablement: 'workspace', permissions: {}, settings: {} } },
    });
    const disable = await instance.inject({
      method: 'PUT',
      url: `${PLUGIN_HOST_STATE_WRITE_PATH}?workspaceId=${WORKSPACE_ID}`,
      headers: authHeaders('good-session'),
      payload: { expectedRevision: 1, nextState: nextStateWith('disabled') },
    });
    expect(disable.statusCode).toBe(200);
    const disableBody = disable.json() as { ok: boolean; data: { revision: number } };
    expect(disableBody.data.revision).toBe(2);
    const enable = await instance.inject({
      method: 'PUT',
      url: `${PLUGIN_HOST_STATE_WRITE_PATH}?workspaceId=${WORKSPACE_ID}`,
      headers: authHeaders('good-session'),
      payload: { expectedRevision: 2, nextState: nextStateWith('workspace') },
    });
    expect(enable.statusCode).toBe(503);
    expect(errorOf(enable).code).toBe('plugin_disabled');
  });

  it('flips the switch off again, and mutations stop answering 503', async () => {
    const instance = app as FastifyInstance;
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_KILL_SWITCH_PATH,
      headers: authHeaders('admin-session'),
      payload: { active: false },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; data: { active: boolean } };
    expect(body.data.active).toBe(false);
    // An empty import body is invalid (400), which proves the
    // gate lifted: while the switch was on the same request
    // answered 503 from the preHandler, before body validation.
    const attempt = await instance.inject({
      method: 'POST',
      url: PLUGIN_IMPORT_PATH,
      headers: authHeaders('good-session'),
      payload: {},
    });
    expect(attempt.statusCode).toBe(400);
    expect(errorOf(attempt).code).toBe('validation_failed');
  });
});
