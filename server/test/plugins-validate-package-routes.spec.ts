// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Route tests for POST /api/plugins/validate-package (AD-1193,
// DA-14-N04). Standalone app with the frozen plugins, mirroring
// citations-routes.spec.ts: proves the HTTP surface, the envelope
// shapes, and the wire error mapping without a database. Service
// semantics themselves are pinned by
// plugins-package-validation.spec.ts.

import Fastify, { LogController, type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  PLUGIN_VALIDATE_PACKAGE_PATH,
  registerPluginValidatePackageRoutes,
} from '../src/routes/plugins-validate-package.js';

const TEST_ORIGIN = 'https://app.example.invalid';
const TEST_PRINCIPAL: SessionPrincipal = { userId: 'user-1', role: 'user', sessionId: 'sess-1' };

let app: FastifyInstance | undefined;

const verifySession: VerifySessionFn = async ({ sessionId }) =>
  sessionId === 'good-session' ? TEST_PRINCIPAL : null;

async function setup(): Promise<FastifyInstance> {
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
  await registerPluginValidatePackageRoutes(instance);
  await instance.ready();
  app = instance;
  return instance;
}

beforeEach(() => {
  app = undefined;
});

afterEach(async () => {
  if (app !== undefined) {
    await app.close();
    app = undefined;
  }
});

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    cookie: 'notegen_session=good-session',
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

const validBody = {
  entries: [
    { path: 'manifest.json', uncompressedSize: 500, compressedSize: 200, isDirectory: false, isSymlink: false },
    { path: 'index.js', uncompressedSize: 1000, compressedSize: 400, isDirectory: false, isSymlink: false },
  ],
  archiveBytes: 1024,
};

describe('POST /api/plugins/validate-package (AD-1193)', () => {
  it('answers 200 with the validated totals in the success envelope', async () => {
    const instance = await setup();
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_VALIDATE_PACKAGE_PATH,
      headers: authHeaders(),
      payload: validBody,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; data: { totalUncompressedBytes: number; entryCount: number } };
    expect(body).toEqual({ ok: true, data: { totalUncompressedBytes: 1500, entryCount: 2 } });
  });

  it('answers 401 without a session', async () => {
    const instance = await setup();
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_VALIDATE_PACKAGE_PATH,
      payload: validBody,
    });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });

  it('answers 403 with a wrong CSRF token and with a wrong Origin', async () => {
    const instance = await setup();
    const badCsrf = await instance.inject({
      method: 'POST',
      url: PLUGIN_VALIDATE_PACKAGE_PATH,
      headers: authHeaders({ 'x-csrf-token': 'bad-csrf' }),
      payload: validBody,
    });
    expect(badCsrf.statusCode).toBe(403);
    expect(errorOf(badCsrf).code).toBe('csrf_invalid');
    const badOrigin = await instance.inject({
      method: 'POST',
      url: PLUGIN_VALIDATE_PACKAGE_PATH,
      headers: authHeaders({ origin: 'https://evil.example.invalid' }),
      payload: validBody,
    });
    expect(badOrigin.statusCode).toBe(403);
    expect(errorOf(badOrigin).code).toBe('origin_rejected');
  });

  it('answers 400 validation_failed for a malformed body', async () => {
    const instance = await setup();
    const missingArchive = await instance.inject({
      method: 'POST',
      url: PLUGIN_VALIDATE_PACKAGE_PATH,
      headers: authHeaders(),
      payload: { entries: [] },
    });
    expect(missingArchive.statusCode).toBe(400);
    const error = errorOf(missingArchive);
    expect(error.code).toBe('validation_failed');
    expect(error.details['field']).toBe('archiveBytes');
    const unknownField = await instance.inject({
      method: 'POST',
      url: PLUGIN_VALIDATE_PACKAGE_PATH,
      headers: authHeaders(),
      payload: { ...validBody, zipBytes: 1024 },
    });
    expect(unknownField.statusCode).toBe(400);
    expect(errorOf(unknownField).details['field']).toBe('zipBytes');
  });

  it('maps a structural failure to 400 validation_failed with pluginError InvalidManifest', async () => {
    const instance = await setup();
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_VALIDATE_PACKAGE_PATH,
      headers: authHeaders(),
      payload: {
        entries: [
          { path: 'link.js', uncompressedSize: 10, compressedSize: 10, isDirectory: false, isSymlink: true },
        ],
        archiveBytes: 1024,
      },
    });
    expect(res.statusCode).toBe(400);
    const error = errorOf(res);
    expect(error.code).toBe('validation_failed');
    expect(error.details['pluginError']).toBe('InvalidManifest');
  });

  it('maps a size limit failure to 413 payload_too_large with pluginError QuotaExceeded', async () => {
    const instance = await setup();
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_VALIDATE_PACKAGE_PATH,
      headers: authHeaders(),
      payload: {
        entries: [
          { path: 'manifest.json', uncompressedSize: 100, compressedSize: 100, isDirectory: false, isSymlink: false },
        ],
        archiveBytes: 20 * 1024 * 1024 + 1,
      },
    });
    expect(res.statusCode).toBe(413);
    const error = errorOf(res);
    expect(error.code).toBe('payload_too_large');
    expect(error.details['pluginError']).toBe('QuotaExceeded');
  });

  it('maps an entry-count limit failure to 413 with pluginError QuotaExceeded', async () => {
    const instance = await setup();
    const entries = Array.from({ length: 257 }, (_, index) => ({
      path: `file-${index}.js`,
      uncompressedSize: 10,
      compressedSize: 10,
      isDirectory: false,
      isSymlink: false,
    }));
    const res = await instance.inject({
      method: 'POST',
      url: PLUGIN_VALIDATE_PACKAGE_PATH,
      headers: authHeaders(),
      payload: { entries, archiveBytes: 1024 },
    });
    expect(res.statusCode).toBe(413);
    expect(errorOf(res).details['pluginError']).toBe('QuotaExceeded');
  });
});
