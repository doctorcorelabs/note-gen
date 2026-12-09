// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Tests for the D-4 rate-limit meter on the E3 plugin endpoints
// (desain E3 seksi 6 R7 and 9; AD-1192 D-4; AD-1160 D-8):
// the generic plugin_meter helpers in middleware/rate-limit.ts
// (60/min per plugin, 240/min per workspace, egress 20/80
// MiB/min, fixed 60-second window, Retry-After 60) and the
// createPluginMeter preHandler + onSend hook in
// middleware/plugin-meter.ts (counts each metered call, answers
// 429 rate_limited with Retry-After on denial, counts response
// bytes and drops the body with 429 when the egress budget is
// exhausted). The meter buckets are separate from the proxy
// buckets: E3 calls are not proxy fetches. No database is
// needed: the helpers run against FakeAuthStore and the hook
// tests run against a bare Fastify instance with the frozen
// auth hooks and a dummy route.

import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { createAuthContext } from '../src/auth/context.js';
import {
  PLUGIN_PROXY_EGRESS_PER_PLUGIN_BYTES_PER_MINUTE,
  PLUGIN_PROXY_EGRESS_PER_WORKSPACE_BYTES_PER_MINUTE,
  PLUGIN_PROXY_PER_PLUGIN_LIMIT_PER_MINUTE,
  PLUGIN_PROXY_PER_WORKSPACE_LIMIT_PER_MINUTE,
} from '../src/auth/values.js';
import {
  defaultVerifyOrigin,
  readCsrfTokenHeader,
  registerAuthHooks,
  type SessionPrincipal,
  type VerifySessionFn,
} from '../src/middleware/auth-hook.js';
import { createPluginMeter } from '../src/middleware/plugin-meter.js';
import {
  checkAndCountPluginMeteredCall,
  checkAndCountPluginMeteredEgress,
  checkAndCountPluginProxyFetch,
} from '../src/middleware/rate-limit.js';
import { successEnvelope } from '../src/plugins/envelope.js';
import { FakeAuthStore } from './auth/fake-store.js';
import { TEST_AUTH_SECRET, TEST_NOW_MS } from './auth/helpers.js';
import { buildTestApp, makeTestAuth, publicHeaders } from './auth/helpers.js';

const TEST_ORIGIN = 'https://app.example.invalid';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

const USER_PRINCIPAL: SessionPrincipal = { userId: USER_ID, role: 'user', sessionId: 'good-session' };

const verifySession: VerifySessionFn = async ({ sessionId }) => {
  if (sessionId === 'good-session') return USER_PRINCIPAL;
  return null;
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()?.close();
  }
});

function authHeaders(sessionId: string): Record<string, string> {
  return {
    cookie: `notegen_session=${sessionId}`,
    origin: TEST_ORIGIN,
    'x-csrf-token': 'good-csrf',
  };
}

async function buildMeterApp(options: {
  store: FakeAuthStore | null;
  authSecret?: string;
  resolveIdentity?: (principal: SessionPrincipal) => Promise<{ workspaceId: string; userId: string; actorId: string | undefined } | null>;
  nowMs?: number;
}): Promise<FastifyInstance> {
  const instance = Fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
  });
  registerAuthHooks(instance, {
    verifySession,
    verifyCsrf: async (request) => readCsrfTokenHeader(request) === 'good-csrf',
    verifyOrigin: defaultVerifyOrigin,
    canonicalOrigin: TEST_ORIGIN,
  });
  const auth = createAuthContext({
    store: options.store,
    authSecret: options.authSecret ?? TEST_AUTH_SECRET,
    clock: () => options.nowMs ?? TEST_NOW_MS,
  });
  const meter = createPluginMeter({ auth, resolveIdentity: options.resolveIdentity });
  instance.get(
    '/api/plugins/:pluginId/ping',
    {
      config: { requiresAuth: true },
      preHandler: [meter.preHandler],
      onSend: [meter.onSend],
    },
    async () => successEnvelope({ pong: true }),
  );
  await instance.ready();
  apps.push(instance);
  return instance;
}

describe('checkAndCountPluginMeteredCall', () => {
  it('allows 60 calls per plugin and denies the 61st with Retry-After 60', async () => {
    const store = new FakeAuthStore();
    const input = {
      store,
      pluginId: 'meter-plugin',
      workspaceId: `ws:${WORKSPACE_ID}`,
      authSecret: TEST_AUTH_SECRET,
      nowMs: TEST_NOW_MS,
    };
    for (let i = 0; i < PLUGIN_PROXY_PER_PLUGIN_LIMIT_PER_MINUTE; i += 1) {
      expect((await checkAndCountPluginMeteredCall(input)).allowed).toBe(true);
    }
    const denied = await checkAndCountPluginMeteredCall(input);
    expect(denied.allowed).toBe(false);
    // TEST_NOW_MS sits exactly on a window start, so the
    // window has the full 60 seconds left.
    expect(denied.retryAfterSeconds).toBe(60);
  });

  it('aggregates the 240/min workspace budget across plugins', async () => {
    const store = new FakeAuthStore();
    const base = {
      store,
      workspaceId: `ws:${WORKSPACE_ID}`,
      authSecret: TEST_AUTH_SECRET,
      nowMs: TEST_NOW_MS,
    };
    // Four plugins at 60 calls each fill the 240 workspace
    // budget without any one plugin hitting its own 60 cap.
    const plugins = ['plugin-a', 'plugin-b', 'plugin-c', 'plugin-d'];
    for (let i = 0; i < PLUGIN_PROXY_PER_WORKSPACE_LIMIT_PER_MINUTE; i += 1) {
      const pluginId = plugins[i % plugins.length] as string;
      expect((await checkAndCountPluginMeteredCall({ ...base, pluginId })).allowed).toBe(true);
    }
    // A fifth plugin with a fresh per-plugin budget is still
    // denied: the workspace budget is what binds.
    expect((await checkAndCountPluginMeteredCall({ ...base, pluginId: 'plugin-e' })).allowed).toBe(
      false,
    );
  });

  it('starts a new window empty', async () => {
    const store = new FakeAuthStore();
    const input = {
      store,
      pluginId: 'meter-plugin',
      workspaceId: `ws:${WORKSPACE_ID}`,
      authSecret: TEST_AUTH_SECRET,
      nowMs: TEST_NOW_MS,
    };
    for (let i = 0; i < PLUGIN_PROXY_PER_PLUGIN_LIMIT_PER_MINUTE; i += 1) {
      await checkAndCountPluginMeteredCall(input);
    }
    expect((await checkAndCountPluginMeteredCall(input)).allowed).toBe(false);
    expect(
      (await checkAndCountPluginMeteredCall({ ...input, nowMs: TEST_NOW_MS + 60 * 1000 })).allowed,
    ).toBe(true);
  });

  it('does not share buckets with the proxy fetch meter', async () => {
    const store = new FakeAuthStore();
    const input = {
      store,
      pluginId: 'meter-plugin',
      workspaceId: `ws:${WORKSPACE_ID}`,
      authSecret: TEST_AUTH_SECRET,
      nowMs: TEST_NOW_MS,
    };
    for (let i = 0; i < PLUGIN_PROXY_PER_PLUGIN_LIMIT_PER_MINUTE; i += 1) {
      await checkAndCountPluginMeteredCall(input);
    }
    expect((await checkAndCountPluginMeteredCall(input)).allowed).toBe(false);
    // The proxy bucket for the same plugin and workspace is
    // untouched: E3 calls are not proxy fetches.
    expect((await checkAndCountPluginProxyFetch(input)).allowed).toBe(true);
  });
});

describe('checkAndCountPluginMeteredEgress', () => {
  it('allows up to 20 MiB per plugin and denies past it', async () => {
    const store = new FakeAuthStore();
    const input = {
      store,
      pluginId: 'meter-plugin',
      workspaceId: `ws:${WORKSPACE_ID}`,
      authSecret: TEST_AUTH_SECRET,
      nowMs: TEST_NOW_MS,
    };
    expect(
      (await checkAndCountPluginMeteredEgress({ ...input, responseBytes: PLUGIN_PROXY_EGRESS_PER_PLUGIN_BYTES_PER_MINUTE }))
        .allowed,
    ).toBe(true);
    expect((await checkAndCountPluginMeteredEgress({ ...input, responseBytes: 1 })).allowed).toBe(false);
  });

  it('allows up to 80 MiB per workspace across plugins', async () => {
    const store = new FakeAuthStore();
    const base = {
      store,
      workspaceId: `ws:${WORKSPACE_ID}`,
      authSecret: TEST_AUTH_SECRET,
      nowMs: TEST_NOW_MS,
    };
    // Four plugins at 20 MiB each fill the 80 MiB workspace
    // budget without any one plugin hitting its own 20 MiB cap.
    const quarter = PLUGIN_PROXY_EGRESS_PER_WORKSPACE_BYTES_PER_MINUTE / 4;
    for (const pluginId of ['plugin-a', 'plugin-b', 'plugin-c', 'plugin-d']) {
      expect(
        (await checkAndCountPluginMeteredEgress({ ...base, pluginId, responseBytes: quarter }))
          .allowed,
      ).toBe(true);
    }
    // A fifth plugin with a fresh per-plugin budget is still
    // denied: the workspace budget is what binds.
    expect(
      (await checkAndCountPluginMeteredEgress({ ...base, pluginId: 'plugin-e', responseBytes: 1 }))
        .allowed,
    ).toBe(false);
  });
});

describe('createPluginMeter hooks', () => {
  it('answers 429 with Retry-After on the 61st call for one plugin', async () => {
    const store = new FakeAuthStore();
    const app = await buildMeterApp({ store });
    let lastStatus = 0;
    let last: Awaited<ReturnType<typeof app.inject>> | undefined;
    for (let i = 0; i < 61; i += 1) {
      last = await app.inject({
        method: 'GET',
        url: '/api/plugins/meter-plugin/ping',
        headers: authHeaders('good-session'),
      });
      lastStatus = last.statusCode;
      if (i < 60) {
        expect(lastStatus).toBe(200);
      }
    }
    expect(lastStatus).toBe(429);
    expect(last?.headers['retry-after']).toBe('60');
    expect((last?.json() as { error?: { code?: unknown } }).error?.code).toBe('rate_limited');
    expect(last?.headers['x-ratelimit-limit']).toBeUndefined();
  });

  it('counts the workspace bucket across plugins', async () => {
    const store = new FakeAuthStore();
    const app = await buildMeterApp({
      store,
      resolveIdentity: async () => ({ workspaceId: WORKSPACE_ID, userId: USER_ID, actorId: undefined }),
    });
    let lastStatus = 0;
    const plugins = ['plugin-a', 'plugin-b', 'plugin-c', 'plugin-d'];
    for (let i = 0; i < 241; i += 1) {
      // Four plugins at 60 calls each fill the 240 workspace
      // budget; the 241st call uses a fifth plugin so only the
      // workspace budget can deny it.
      const pluginId = i < 240 ? (plugins[i % plugins.length] as string) : 'plugin-e';
      const res = await app.inject({
        method: 'GET',
        url: `/api/plugins/${pluginId}/ping`,
        headers: authHeaders('good-session'),
      });
      lastStatus = res.statusCode;
      if (i < 240) {
        expect(lastStatus).toBe(200);
      }
    }
    expect(lastStatus).toBe(429);
  });

  it('keys the workspace bucket by the resolved session workspace, not the user id', async () => {
    const store = new FakeAuthStore();
    const app = await buildMeterApp({
      store,
      resolveIdentity: async () => ({ workspaceId: WORKSPACE_ID, userId: USER_ID, actorId: undefined }),
    });
    for (let i = 0; i < 60; i += 1) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/plugins/meter-plugin/ping',
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(200);
    }
    const denied = await app.inject({
      method: 'GET',
      url: '/api/plugins/meter-plugin/ping',
      headers: authHeaders('good-session'),
    });
    expect(denied.statusCode).toBe(429);
  });

  it('lets requests through unmetered when there is no auth store', async () => {
    const app = await buildMeterApp({ store: null });
    for (let i = 0; i < 65; i += 1) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/plugins/meter-plugin/ping',
        headers: authHeaders('good-session'),
      });
      expect(res.statusCode).toBe(200);
    }
  });

  it('drops the body with 429 when the egress budget is exhausted', async () => {
    const store = new FakeAuthStore();
    // Spend the whole 20 MiB plugin egress budget up front.
    await checkAndCountPluginMeteredEgress({
      store,
      pluginId: 'meter-plugin',
      workspaceId: `user:${USER_ID}`,
      responseBytes: PLUGIN_PROXY_EGRESS_PER_PLUGIN_BYTES_PER_MINUTE,
      authSecret: TEST_AUTH_SECRET,
      nowMs: TEST_NOW_MS,
    });
    const app = await buildMeterApp({ store });
    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/meter-plugin/ping',
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('60');
    expect((res.json() as { error?: { code?: unknown } }).error?.code).toBe('rate_limited');
    expect((res.json() as { ok?: unknown }).ok).toBe(false);
  });

  it('passes a normal response through unchanged when the egress budget allows it', async () => {
    const store = new FakeAuthStore();
    const app = await buildMeterApp({ store });
    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/meter-plugin/ping',
      headers: authHeaders('good-session'),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, data: { pong: true } });
  });
});

describe('E3 routes registered through the generated index', () => {
  it('answers 401 (not 404) without a session on all 14 E3 routes', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const routes: Array<[string, string]> = [
      ['GET', '/api/plugins/some-plugin/storage/device:some-plugin:k'],
      ['PUT', '/api/plugins/some-plugin/storage/device:some-plugin:k'],
      ['DELETE', '/api/plugins/some-plugin/storage/device:some-plugin:k'],
      ['GET', '/api/plugins/some-plugin/locale?locale=en&expectedVersion=1.0.0&expectedContentHash=00'],
      ['GET', '/api/plugins/some-plugin/resources?path=a.js&expectedVersion=1.0.0&expectedContentHash=00'],
      ['POST', '/api/plugins/workspace/notes/open-or-create'],
      ['GET', '/api/plugins/workspace/notes?relativePath=a.md&pluginId=some-plugin&workspaceId=w'],
      ['GET', '/api/plugins/workspace/notes/list?pluginId=some-plugin&workspaceId=w'],
      ['PUT', '/api/plugins/workspace/notes'],
      ['DELETE', '/api/plugins/workspace/notes'],
      ['POST', '/api/plugins/workspace/notes/move'],
      ['GET', '/api/plugins/workspace/attachments?relativePath=a.png&pluginId=some-plugin&workspaceId=w'],
      ['POST', '/api/plugins/workspace/attachments'],
      ['GET', '/api/plugins/workspace/notes/preview-chunk?relativePath=a.md&offset=0&length=10&pluginId=some-plugin&workspaceId=w'],
    ];
    for (const [method, url] of routes) {
      const res = await app.inject({ method: method as 'GET', url, headers: publicHeaders() });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});
