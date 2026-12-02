// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE for the full text.

// G-F2-6 wave W1 group B tests (DA-02-F07, F09, F10, F11, F19,
// F20, K08). Each describe pins one finding's behavior against
// the real routes or the real store fakes, so a regression in the
// cookie name, the expiry re-check, the minting preflight, the
// audit metadata, the epoch-bump revocation, or the dummy-hash
// cache fails here first.

import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuthContext } from '../../src/auth/context.js';
import { hashToken } from '../../src/auth/crypto.js';
import { loadSessionAndUser } from '../../src/middleware/session.js';
import { createCsrfVerifier } from '../../src/middleware/csrf.js';
import { parseSessionCookieId } from '../../src/middleware/auth-hook.js';
import type { SessionPrincipal } from '../../src/middleware/auth-hook.js';
import { createSessionForLogin } from '../../src/auth/service.js';
import { SESSION_IDLE_MS } from '../../src/auth/values.js';
import type { AuditEventType } from '../../src/auth/values.js';
import { deriveSealKey, sealTotpSecret } from '../../src/auth/totp-seal.js';
import { decodeBase32, totpCodeAt, currentTotpCounter } from '../../src/auth/totp-verify.js';
import { recoveryCodeHash } from '../../src/services/auth/totp-enroll.js';
import { completePasswordReset, type PasswordResetStore, type ActionTokenRow } from '../../src/services/auth/password-reset.js';
import type { PasswordHasher } from '../../src/auth/passwords.js';
import {
  TEST_ENCRYPTION_KEY,
  TEST_NOW_MS,
  USER_AGENT,
  bodyOf,
  buildTestApp,
  cookieFromResponse,
  loginAs,
  makeTestAuth,
  publicHeaders,
  seedLoggedInUser,
  sessionHeaders,
  type TestAuth,
} from './helpers.js';

const TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const RECOVERY_CODE = 'abcd-efgh-ijkm-npqr';
const SECOND_RECOVERY_CODE = 'stuv-wxyz-2345-6789';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length > 0) {
    const app = apps.pop();
    if (app !== undefined) {
      await app.close();
    }
  }
});

function fakeRequest(headers: Record<string, string | string[] | undefined>): unknown {
  return { headers };
}

function currentCode(nowMs: number): string {
  return totpCodeAt(decodeBase32(TOTP_SECRET), currentTotpCounter(nowMs));
}

async function seedTotpUser(fixture: TestAuth, email: string, password: string): Promise<string> {
  const hash = await fixture.hasher.hash(password);
  const user = fixture.store.seedUser({ email, passwordHash: hash, totpEnabled: true });
  const key = deriveSealKey(TEST_ENCRYPTION_KEY);
  if (key === null) {
    throw new Error('test encryption key did not derive');
  }
  fixture.store.seedTotp(user.id, { secretSealed: sealTotpSecret(TOTP_SECRET, key) });
  return user.id;
}

describe('DA-02-F07 parseSessionCookieId with an expected name', () => {
  it('accepts only the expected name and ignores the other name', () => {
    const both = 'notegen_session=dev-id; __Host-notegen_session=prod-id';
    expect(parseSessionCookieId(fakeRequest({ cookie: both }) as never, '__Host-notegen_session')).toBe('prod-id');
    expect(parseSessionCookieId(fakeRequest({ cookie: both }) as never, 'notegen_session')).toBe('dev-id');
    expect(parseSessionCookieId(fakeRequest({ cookie: 'notegen_session=dev-id' }) as never, '__Host-notegen_session')).toBeUndefined();
    expect(parseSessionCookieId(fakeRequest({ cookie: '__Host-notegen_session=prod-id' }) as never, 'notegen_session')).toBeUndefined();
  });

  it('keeps the legacy fall-through without an expected name', () => {
    expect(parseSessionCookieId(fakeRequest({ cookie: 'notegen_session=dev-id; __Host-notegen_session=prod-id' }) as never)).toBe('prod-id');
    expect(parseSessionCookieId(fakeRequest({ cookie: 'other=x; notegen_session=dev-id' }) as never)).toBe('dev-id');
  });
});

describe('DA-02-F07 hook and logout cookie names', () => {
  it('rejects the development cookie name when the configuration is secure', async () => {
    const fixture = makeTestAuth({ cookieSecure: true });
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const login = await seedLoggedInUser(fixture, app, { email: 'f07@example.invalid', password: 'correct-horse-battery-staple' });
    expect(login.cookie.startsWith('__Host-notegen_session=')).toBe(true);
    const sessionId = login.cookie.split('=')[1] as string;
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `notegen_session=${sessionId}`, 'user-agent': USER_AGENT },
    });
    expect(res.statusCode).toBe(401);
    const ok = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: login.cookie, 'user-agent': USER_AGENT },
    });
    expect(ok.statusCode).toBe(200);
  });

  it('logout clears both cookie names', async () => {
    const fixture = makeTestAuth({ cookieSecure: true });
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const login = await seedLoggedInUser(fixture, app, { email: 'f07b@example.invalid', password: 'correct-horse-battery-staple' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: sessionHeaders(login.cookie, login.csrfToken),
    });
    expect(res.statusCode).toBe(200);
    const raw = res.headers['set-cookie'];
    const values = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
    expect(values).toHaveLength(2);
    expect(values.some((v) => v.startsWith('__Host-notegen_session=;'))).toBe(true);
    expect(values.some((v) => v.startsWith('notegen_session=;'))).toBe(true);
  });
});

describe('DA-02-F09 loadSessionAndUser expiry re-check', () => {
  it('returns null for an idle-expired session and for an absolutely expired session', async () => {
    const fixture = makeTestAuth();
    const user = fixture.store.seedUser({ email: 'f09@example.invalid', passwordHash: 'hash' });
    const created = await createSessionForLogin(
      fixture.auth,
      fixture.store,
      user,
      { headers: {}, ip: '127.0.0.1' } as never,
      new Date(TEST_NOW_MS),
    );
    const principal: SessionPrincipal = {
      userId: user.id,
      role: 'user',
      sessionId: created.row.id,
      credentialEpoch: 1,
    };
    const loaded = await loadSessionAndUser(fixture.auth, { headers: {} } as never, principal);
    expect(loaded?.row.id).toBe(created.row.id);
    const row = fixture.store.sessions.get(created.row.id);
    if (row === undefined) {
      throw new Error('seeded session row missing');
    }
    row.lastSeenAt = new Date(TEST_NOW_MS - SESSION_IDLE_MS - 1000);
    expect(await loadSessionAndUser(fixture.auth, { headers: {} } as never, principal)).toBeNull();
    row.lastSeenAt = new Date(TEST_NOW_MS);
    row.absoluteExpiresAt = new Date(TEST_NOW_MS - 1000);
    expect(await loadSessionAndUser(fixture.auth, { headers: {} } as never, principal)).toBeNull();
  });

  it('the CSRF verifier rejects an idle-expired session', async () => {
    const fixture = makeTestAuth();
    const user = fixture.store.seedUser({ email: 'f09b@example.invalid', passwordHash: 'hash' });
    const created = await createSessionForLogin(
      fixture.auth,
      fixture.store,
      user,
      { headers: {}, ip: '127.0.0.1' } as never,
      new Date(TEST_NOW_MS),
    );
    const principal: SessionPrincipal = {
      userId: user.id,
      role: 'user',
      sessionId: created.row.id,
      credentialEpoch: 1,
    };
    const verify = createCsrfVerifier(fixture.auth);
    const request = { headers: { 'x-csrf-token': created.csrfToken } } as never;
    expect(await verify(request, principal)).toBe(true);
    const row = fixture.store.sessions.get(created.row.id);
    if (row === undefined) {
      throw new Error('seeded session row missing');
    }
    row.lastSeenAt = new Date(TEST_NOW_MS - SESSION_IDLE_MS - 1000);
    expect(await verify(request, principal)).toBe(false);
  });
});

describe('DA-02-F09 CSRF verifier fails with 503 on a database failure', () => {
  it('throws service_unavailable without a store and on a store error', async () => {
    const noStore = createAuthContext({ store: null, hasher: makeTestAuth().hasher });
    const principal: SessionPrincipal = { userId: 'u', role: 'user', sessionId: 's' };
    const request = { headers: { 'x-csrf-token': 'x' } } as never;
    await expect(createCsrfVerifier(noStore)(request, principal)).rejects.toMatchObject({
      statusCode: 503,
      code: 'service_unavailable',
    });
    const fixture = makeTestAuth();
    fixture.store.failFindSessionById = true;
    await expect(createCsrfVerifier(fixture.auth)(request, principal)).rejects.toMatchObject({
      statusCode: 503,
      code: 'service_unavailable',
    });
  });
});

describe('DA-02-F10 minting preflight without AUTH_SECRET', () => {
  it('password change fails 503 before the replacement, password and sessions intact', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const login = await seedLoggedInUser(fixture, app, { email: 'f10@example.invalid', password: 'correct-horse-battery-staple' });
    const before = fixture.store.users.get(login.userId);
    if (before === undefined) {
      throw new Error('seeded user missing');
    }
    const hashBefore = before.passwordHash;
    const noSecret = makeTestAuth({ store: fixture.store, authSecret: undefined });
    const bare = await buildTestApp(noSecret.auth);
    apps.push(bare);
    const res = await bare.inject({
      method: 'POST',
      url: '/api/auth/password/change',
      headers: { ...sessionHeaders(login.cookie, login.csrfToken), 'content-type': 'application/json' },
      payload: { currentPassword: 'correct-horse-battery-staple', newPassword: 'correct-horse-battery-staple-2' },
    });
    expect(res.statusCode).toBe(503);
    expect(bodyOf(res).error?.code).toBe('service_unavailable');
    const after = fixture.store.users.get(login.userId);
    expect(after?.passwordHash).toBe(hashBefore);
    expect(after?.credentialEpoch).toBe(before.credentialEpoch);
    expect(fixture.store.sessions.size).toBe(1);
    expect(fixture.store.auditEvents.some((e) => e.eventType === 'password_changed')).toBe(false);
  });

  it('step-up fails 503 before the TOTP claim, the code stays usable', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const userId = await seedTotpUser(fixture, 'f10-totp@example.invalid', 'correct-horse-battery-staple');
    const first = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { email: 'f10-totp@example.invalid', password: 'correct-horse-battery-staple' },
    });
    expect(first.statusCode).toBe(202);
    const challengeToken = (bodyOf(first).data as { challengeToken: string }).challengeToken;
    const second = await app.inject({
      method: 'POST',
      url: '/api/auth/login/totp',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { challengeToken, code: currentCode(fixture.clock.nowMs) },
    });
    expect(second.statusCode).toBe(200);
    const cookie = cookieFromResponse(second);
    const csrfToken = (bodyOf(second).data as { csrfToken: string }).csrfToken;
    if (cookie === undefined) {
      throw new Error('TOTP login found no Set-Cookie header');
    }
    const noSecret = makeTestAuth({ store: fixture.store, authSecret: undefined });
    const bare = await buildTestApp(noSecret.auth);
    apps.push(bare);
    // The login already claimed this step; the step-up must not
    // claim anything new. The preflight fires first (503), so the
    // recorded step is unchanged by the failed step-up.
    const beforeStep = (await fixture.store.findTotpCredential(userId))?.lastUsedStep;
    const res = await bare.inject({
      method: 'POST',
      url: '/api/auth/step-up',
      headers: { ...sessionHeaders(cookie, csrfToken), 'content-type': 'application/json' },
      payload: { password: 'correct-horse-battery-staple', code: currentCode(fixture.clock.nowMs) },
    });
    expect(res.statusCode).toBe(503);
    expect(bodyOf(res).error?.code).toBe('service_unavailable');
    const credential = await fixture.store.findTotpCredential(userId);
    expect(credential?.lastUsedStep).toBe(beforeStep);
  });

  it('login/totp fails 503 before the TOTP claim, no session is created', async () => {
    // Login step 1 needs AUTH_SECRET for the rate-limit buckets,
    // so it runs on the secret app; only step 2 runs on the
    // secret-less app, sharing the same store.
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const userId = await seedTotpUser(fixture, 'f10-login@example.invalid', 'correct-horse-battery-staple');
    const first = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { email: 'f10-login@example.invalid', password: 'correct-horse-battery-staple' },
    });
    expect(first.statusCode).toBe(202);
    const challengeToken = (bodyOf(first).data as { challengeToken: string }).challengeToken;
    const noSecret = makeTestAuth({ store: fixture.store, authSecret: undefined });
    const bare = await buildTestApp(noSecret.auth);
    apps.push(bare);
    const second = await bare.inject({
      method: 'POST',
      url: '/api/auth/login/totp',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { challengeToken, code: currentCode(fixture.clock.nowMs) },
    });
    expect(second.statusCode).toBe(503);
    expect(bodyOf(second).error?.code).toBe('service_unavailable');
    expect(fixture.store.sessions.size).toBe(0);
    const credential = await fixture.store.findTotpCredential(userId);
    expect(credential?.lastUsedStep).toBeNull();
  });
});

describe('DA-02-F11 audit metadata per katalog 12.1', () => {
  function lastEvent(fixture: TestAuth, type: string) {
    const events = fixture.store.auditEvents.filter((e) => e.eventType === type);
    return events[events.length - 1];
  }

  it('login_succeeded carries session id, device label, and TOTP/recovery flags', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    await seedTotpUser(fixture, 'f11-totp@example.invalid', 'correct-horse-battery-staple');
    const first = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { email: 'f11-totp@example.invalid', password: 'correct-horse-battery-staple' },
    });
    expect(first.statusCode).toBe(202);
    const challengeToken = (bodyOf(first).data as { challengeToken: string }).challengeToken;
    const second = await app.inject({
      method: 'POST',
      url: '/api/auth/login/totp',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { challengeToken, code: currentCode(fixture.clock.nowMs) },
    });
    expect(second.statusCode).toBe(200);
    const event = lastEvent(fixture, 'login_succeeded');
    expect(event).toBeDefined();
    expect(event?.metadata).toMatchObject({ totpUsed: true, recoveryCodeUsed: false });
    expect(typeof event?.metadata.sessionId).toBe('string');
    expect(typeof event?.metadata.deviceLabel).toBe('string');
  });

  it('login_failed carries the failed stage for password and for TOTP', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    await seedTotpUser(fixture, 'f11-fail@example.invalid', 'correct-horse-battery-staple');
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { email: 'f11-fail@example.invalid', password: 'wrong-password-here' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(lastEvent(fixture, 'login_failed')?.metadata).toMatchObject({ stage: 'password' });
    const first = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { email: 'f11-fail@example.invalid', password: 'correct-horse-battery-staple' },
    });
    expect(first.statusCode).toBe(202);
    const challengeToken = (bodyOf(first).data as { challengeToken: string }).challengeToken;
    const bad = await app.inject({
      method: 'POST',
      url: '/api/auth/login/totp',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { challengeToken, code: '000000' },
    });
    expect(bad.statusCode).toBe(401);
    expect(lastEvent(fixture, 'login_failed')?.metadata).toMatchObject({ stage: 'totp' });
  });

  it('logout carries the session id and logout_all carries the deleted count', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const firstLogin = await seedLoggedInUser(fixture, app, { email: 'f11-out@example.invalid', password: 'correct-horse-battery-staple' });
    const secondLogin = await loginAs(app, 'f11-out@example.invalid', 'correct-horse-battery-staple');
    expect(fixture.store.sessions.size).toBe(2);
    const out = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: sessionHeaders(firstLogin.cookie, firstLogin.csrfToken),
    });
    expect(out.statusCode).toBe(200);
    const logoutEvent = lastEvent(fixture, 'logout');
    expect(typeof logoutEvent?.metadata.sessionId).toBe('string');
    expect(fixture.store.sessions.size).toBe(1);
    const stepped = await app.inject({
      method: 'POST',
      url: '/api/auth/step-up',
      headers: { ...sessionHeaders(secondLogin.cookie, secondLogin.csrfToken), 'content-type': 'application/json' },
      payload: { password: 'correct-horse-battery-staple' },
    });
    expect(stepped.statusCode).toBe(200);
    const stepEvent = lastEvent(fixture, 'step_up_succeeded');
    expect(typeof stepEvent?.metadata.sessionId).toBe('string');
    // Step-up rotates the session: the logout-all call must carry
    // the new cookie from the step-up response, not the old one.
    const rotatedCookie = cookieFromResponse(stepped);
    if (rotatedCookie === undefined) {
      throw new Error('step-up found no Set-Cookie header');
    }
    const all = await app.inject({
      method: 'POST',
      url: '/api/auth/logout-all',
      headers: sessionHeaders(rotatedCookie, (bodyOf(stepped).data as { csrfToken: string }).csrfToken),
    });
    expect(all.statusCode).toBe(200);
    expect(lastEvent(fixture, 'logout_all')?.metadata).toMatchObject({ revokedSessions: 1 });
    expect(fixture.store.sessions.size).toBe(0);
  });

  it('recovery_code_used carries the remaining-code count', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const userId = await seedTotpUser(fixture, 'f11-rec@example.invalid', 'correct-horse-battery-staple');
    fixture.store.seedRecoveryCode(userId, recoveryCodeHash(RECOVERY_CODE));
    fixture.store.seedRecoveryCode(userId, recoveryCodeHash(SECOND_RECOVERY_CODE));
    const first = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { email: 'f11-rec@example.invalid', password: 'correct-horse-battery-staple' },
    });
    expect(first.statusCode).toBe(202);
    const challengeToken = (bodyOf(first).data as { challengeToken: string }).challengeToken;
    const second = await app.inject({
      method: 'POST',
      url: '/api/auth/login/totp',
      headers: publicHeaders({ 'content-type': 'application/json' }),
      payload: { challengeToken, recoveryCode: RECOVERY_CODE },
    });
    expect(second.statusCode).toBe(200);
    expect(lastEvent(fixture, 'recovery_code_used')?.metadata).toMatchObject({ remainingCodes: 1 });
    expect(lastEvent(fixture, 'login_succeeded')?.metadata).toMatchObject({
      totpUsed: false,
      recoveryCodeUsed: true,
    });
  });
});

describe('DA-02-F19 epoch bump revokes pre-session credentials', () => {
  async function seedPreSession(fixture: TestAuth, userId: string, otherId: string) {
    const now = new Date(TEST_NOW_MS);
    for (const n of [1, 2]) {
      await fixture.store.createSession({
        userId,
        sessionHash: hashToken(`session-${n}`),
        csrfTokenHash: hashToken(`csrf-${n}`),
        credentialEpoch: 1,
        deviceLabel: `device-${n}`,
        userAgent: USER_AGENT,
        createdIp: '127.0.0.1',
        lastSeenIp: '127.0.0.1',
        createdAt: now,
        absoluteExpiresAt: new Date(TEST_NOW_MS + 30 * 24 * 60 * 60 * 1000),
        stepUpAt: null,
      });
    }
    const challenge = await fixture.store.createLoginChallenge({
      userId,
      challengeHash: hashToken('challenge-1'),
      createdIp: '127.0.0.1',
      userAgentHash: hashToken(USER_AGENT),
      expiresAt: new Date(TEST_NOW_MS + 5 * 60 * 1000),
    });
    const otherChallenge = await fixture.store.createLoginChallenge({
      userId: otherId,
      challengeHash: hashToken('challenge-other'),
      createdIp: '127.0.0.1',
      userAgentHash: hashToken(USER_AGENT),
      expiresAt: new Date(TEST_NOW_MS + 5 * 60 * 1000),
    });
    const resetToken = fixture.store.seedActionToken(userId, 'reset_password');
    const inviteToken = fixture.store.seedActionToken(userId, 'invitation');
    const otherReset = fixture.store.seedActionToken(otherId, 'reset_password');
    return { challenge, otherChallenge, resetToken, inviteToken, otherReset };
  }

  it('bumpEpoch deletes sessions, challenges, and reset tokens, keeps invitations and other users', async () => {
    const fixture = makeTestAuth();
    const user = fixture.store.seedUser({ email: 'f19@example.invalid', passwordHash: 'hash' });
    const other = fixture.store.seedUser({ email: 'f19-other@example.invalid', passwordHash: 'hash' });
    const seeded = await seedPreSession(fixture, user.id, other.id);
    const result = await fixture.store.bumpEpochAndRevokeAllSessions(user.id, (revokedSessions) => ({
      userId: user.id,
      actorUserId: user.id,
      eventType: 'logout_all',
      ip: null,
      userAgent: null,
      metadata: { revokedSessions },
    }));
    expect(result).toEqual({ epoch: 2, revokedSessions: 2 });
    expect(fixture.store.sessions.size).toBe(0);
    expect(await fixture.store.findChallengeByHash(hashToken('challenge-1'))).toBeNull();
    expect(await fixture.store.findChallengeByHash(hashToken('challenge-other'))).not.toBeNull();
    expect(fixture.store.actionTokens.has(seeded.resetToken)).toBe(false);
    expect(fixture.store.actionTokens.has(seeded.inviteToken)).toBe(true);
    expect(fixture.store.actionTokens.has(seeded.otherReset)).toBe(true);
    const event = fixture.store.auditEvents.find((e) => e.eventType === 'logout_all');
    expect(event?.metadata).toMatchObject({ revokedSessions: 2 });
  });

  it('replaceUserPassword deletes the same pre-session credentials', async () => {
    const fixture = makeTestAuth();
    const user = fixture.store.seedUser({ email: 'f19b@example.invalid', passwordHash: 'hash' });
    const other = fixture.store.seedUser({ email: 'f19b-other@example.invalid', passwordHash: 'hash' });
    const seeded = await seedPreSession(fixture, user.id, other.id);
    const epoch = await fixture.store.replaceUserPassword(user.id, {
      passwordHash: 'new-hash',
      passwordChangedAt: new Date(TEST_NOW_MS),
    });
    expect(epoch).toBe(2);
    expect(fixture.store.sessions.size).toBe(0);
    expect(await fixture.store.findChallengeByHash(hashToken('challenge-1'))).toBeNull();
    expect(fixture.store.actionTokens.has(seeded.resetToken)).toBe(false);
    expect(fixture.store.actionTokens.has(seeded.inviteToken)).toBe(true);
  });
});

describe('DA-02-K08 audit slot on replaceUserPassword', () => {
  it('password change writes password_changed with the account id', async () => {
    const fixture = makeTestAuth();
    const app = await buildTestApp(fixture.auth);
    apps.push(app);
    const login = await seedLoggedInUser(fixture, app, { email: 'k08@example.invalid', password: 'correct-horse-battery-staple' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password/change',
      headers: { ...sessionHeaders(login.cookie, login.csrfToken), 'content-type': 'application/json' },
      payload: { currentPassword: 'correct-horse-battery-staple', newPassword: 'correct-horse-battery-staple-2' },
    });
    expect(res.statusCode).toBe(200);
    const event = fixture.store.auditEvents.find((e) => e.eventType === 'password_changed');
    expect(event).toBeDefined();
    expect(event?.metadata).toMatchObject({ userId: login.userId });
  });

  it('completePasswordReset writes password_reset_completed with the account id', async () => {
    const fixture = makeTestAuth();
    const user = fixture.store.seedUser({ email: 'k08-reset@example.invalid', passwordHash: 'hash' });
    const tokens = new Map<string, ActionTokenRow>();
    const resetStore: PasswordResetStore = {
      async createResetToken(input) {
        const row: ActionTokenRow = {
          id: 'token-1',
          userId: input.userId,
          email: input.email,
          purpose: 'reset_password',
          tokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
          usedAt: null,
          createdAt: new Date(TEST_NOW_MS),
          createdByUserId: null,
        };
        tokens.set(row.id, row);
        return row;
      },
      async findActionTokenByHash(tokenHash) {
        return [...tokens.values()].find((row) => row.tokenHash === tokenHash) ?? null;
      },
      async claimActionToken(id, usedAt) {
        const row = tokens.get(id);
        if (row === undefined || row.usedAt !== null) {
          return false;
        }
        row.usedAt = usedAt;
        return true;
      },
    };
    const tokenRow = await resetStore.createResetToken({
      userId: user.id,
      email: user.email,
      tokenHash: hashToken('reset-token-value'),
      expiresAt: new Date(TEST_NOW_MS + 60 * 60 * 1000),
    });
    const returned = await completePasswordReset({
      store: fixture.store,
      resetStore,
      hasher: fixture.hasher,
      tokenRow,
      user,
      newPassword: 'correct-horse-battery-staple-2',
      now: new Date(TEST_NOW_MS),
      audit: {
        userId: user.id,
        actorUserId: user.id,
        // The V3-02 reset event names are asserted past the frozen
        // AuditEventType union, exactly as the production route
        // does (see password-reset.ts).
        eventType: 'password_reset_completed' as AuditEventType,
        ip: null,
        userAgent: null,
        metadata: { userId: user.id },
      },
    });
    expect(returned.id).toBe(user.id);
    const event = fixture.store.auditEvents.find(
      (e) => e.eventType === ('password_reset_completed' as AuditEventType),
    );
    expect(event).toBeDefined();
    expect(event?.metadata).toMatchObject({ userId: user.id });
    expect(fixture.store.users.get(user.id)?.passwordHash).not.toBe('hash');
  });
});

describe('DA-02-F20 dummy hash rejection does not poison the cache', () => {
  it('retries the hash after a rejection and succeeds on the second call', async () => {
    let calls = 0;
    const flakyHasher: PasswordHasher = {
      async hash(_password: string): Promise<string> {
        calls += 1;
        if (calls === 1) {
          throw new Error('injected hash failure');
        }
        return 'flaky-hash-ok';
      },
      async verify(): Promise<boolean> {
        return false;
      },
      needsRehash(): boolean {
        return false;
      },
    };
    const auth = createAuthContext({ store: null, hasher: flakyHasher });
    await expect(auth.dummyPasswordHash()).rejects.toThrow('injected hash failure');
    await expect(auth.dummyPasswordHash()).resolves.toBe('flaky-hash-ok');
    expect(calls).toBe(2);
    await expect(auth.dummyPasswordHash()).resolves.toBe('flaky-hash-ok');
    expect(calls).toBe(2);
  });
});
