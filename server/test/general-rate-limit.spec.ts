// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// App-level tests for the global general API limits (desain-auth.md
// section 6.5; G-F2-6 W1 G01): the 60/min IP bucket for requests
// without a session and the 240/min per-account bucket for
// authenticated requests, wired in app.ts around the session hook.
// AD-1188: a request carrying a session cookie that does not verify
// is counted exactly once in the IP bucket. Health probes are never
// limited; agent routes are never counted here (the agent guard
// owns their limits).

import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  buildTestApp,
  makeTestAuth,
  publicHeaders,
  seedLoggedInUser,
  sessionHeaders,
} from './auth/helpers.js';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()?.close();
  }
});

describe('general API limits (G01)', () => {
  it('answers 429 on the 61st unauthenticated request to a data endpoint', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    let lastStatus = 0;
    let last: Awaited<ReturnType<typeof app.inject>> | undefined;
    for (let i = 0; i < 61; i += 1) {
      last = await app.inject({ method: 'GET', url: '/api/auth/csrf', headers: publicHeaders() });
      lastStatus = last.statusCode;
      if (i < 60) {
        expect(lastStatus).toBe(401);
      }
    }
    expect(lastStatus).toBe(429);
    expect(last?.headers['retry-after']).toBeDefined();
    expect(Number(last?.headers['retry-after'])).toBeGreaterThan(0);
    expect(last?.headers['x-ratelimit-limit']).toBeUndefined();
    expect(last?.headers['x-ratelimit-remaining']).toBeUndefined();
    expect((last?.json() as { error?: { code?: unknown } }).error?.code).toBe('rate_limited');
  });

  it('answers 429 on the 241st authenticated request to a data endpoint', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const session = await seedLoggedInUser(fixture, app, {
      email: 'user@example.invalid',
      password: 'correct-horse-battery-staple',
    });
    let lastStatus = 0;
    let last: Awaited<ReturnType<typeof app.inject>> | undefined;
    for (let i = 0; i < 241; i += 1) {
      last = await app.inject({
        method: 'GET',
        url: '/api/auth/csrf',
        headers: sessionHeaders(session.cookie, session.csrfToken),
      });
      lastStatus = last.statusCode;
      if (i < 240) {
        expect(lastStatus).toBe(200);
      }
    }
    expect(lastStatus).toBe(429);
    expect(last?.headers['retry-after']).toBeDefined();
    expect((last?.json() as { error?: { code?: unknown } }).error?.code).toBe('rate_limited');
  });

  it('never limits health probes', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    for (let i = 0; i < 70; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/api/health/live', headers: publicHeaders() });
      expect(res.statusCode).toBe(200);
    }
  });

  it('never counts agent routes in the general buckets', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    for (let i = 0; i < 61; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/api/agent/marks', headers: publicHeaders() });
      expect(res.statusCode).toBe(401);
    }
  });

  it('counts a request carrying an unverifiable session cookie exactly once in the IP bucket (AD-1188)', async () => {
    // AD-1188 amends AD-40 and REPLACES the old pin (which
    // asserted such a request was counted by neither bucket):
    // the session hook counts a request whose session cookie
    // does not verify into the IP bucket (60/min), so exactly
    // one bucket applies per request. The 61st request answers
    // 429, which proves exactly-once counting: zero counting
    // would answer 401 throughout, double counting would 429
    // at the 31st request.
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    let lastStatus = 0;
    let last: Awaited<ReturnType<typeof app.inject>> | undefined;
    for (let i = 0; i < 61; i += 1) {
      last = await app.inject({
        method: 'GET',
        url: '/api/auth/csrf',
        headers: publicHeaders({ cookie: 'notegen_session=garbage-value' }),
      });
      lastStatus = last.statusCode;
      if (i < 60) {
        expect(lastStatus).toBe(401);
      }
    }
    expect(lastStatus).toBe(429);
    expect(last?.headers['retry-after']).toBeDefined();
    expect(Number(last?.headers['retry-after'])).toBeGreaterThan(0);
    expect(last?.headers['x-ratelimit-limit']).toBeUndefined();
    expect(last?.headers['x-ratelimit-remaining']).toBeUndefined();
    expect((last?.json() as { error?: { code?: unknown } }).error?.code).toBe('rate_limited');
  });
});
