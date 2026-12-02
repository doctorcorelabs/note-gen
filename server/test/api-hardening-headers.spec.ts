// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// DA-19-07: every API reply must carry X-Content-Type-Options:
// nosniff through the global onSend hook in buildApp, including
// routes that do not set the header themselves. No CSP header is
// set by the hook.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { ServerConfig } from '../src/config.js';

function testConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    host: '127.0.0.1',
    port: 3001,
    databaseUrl: 'postgres://placeholder/placeholder',
    workspaceRoot: '/tmp',
    nodeEnv: 'development',
    logLevel: 'silent',
    checkTimeoutMs: 2000,
    overallTimeoutMs: 5000,
    warnings: [],
    registrationMode: 'closed',
    publicBaseUrl: undefined,
    trustProxy: false,
    cookieSecure: true,
    cfAccessEnabled: false,
    cfAccessTeamDomain: undefined,
    cfAccessAud: undefined,
    cfAccessServiceAud: undefined,
    cfAccessJwksCacheTtlSeconds: 3600,
    jwtAudience: undefined,
    authSecretConfigured: false,
    authSecretLengthOk: false,
    encryptionKeyConfigured: false,
    setupTokenConfigured: false,
    setupTokenLengthOk: false,
    maxBodyBytes: 1048576,
    ...overrides,
  };
}

describe('global response hardening (DA-19-07)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    app = await buildApp({ config: testConfig(), pool: null, version: '0.39.2-fork.1' });
  });

  afterEach(async () => {
    await app.close();
  });

  it('sets nosniff on the liveness route', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health/live' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('sets nosniff on an unknown route (error envelope)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/no-such-route' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('sets no CSP header on a plain JSON reply', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health/live' });
    expect(res.headers['content-security-policy']).toBeUndefined();
  });
});
