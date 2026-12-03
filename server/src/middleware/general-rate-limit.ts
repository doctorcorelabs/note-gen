// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Global wiring for the general API limits (desain-auth.md
// section 6.5; G-F2-6 W1 G01, AD-1124): 240 requests per minute
// per account for authenticated requests, 60 per minute per IP for
// requests without a session. Exactly one bucket applies per
// request, mirroring checkGeneralApiLimit.
//
// Two preHandlers, because the session hook is frozen (AD-40) and
// short-circuits with 401 before any later hook runs, while the
// design requires unauthenticated requests to be counted too
// ("request tanpa sesi ke endpoint data (yang akan 401, tetapi
// tetap dihitung agar pemindaian dibatasi)"):
//
// 1. IP hook, registered BEFORE registerAuthHooks (order: Access,
//    rate limit, session, CSRF/Origin; cf-access.ts). It counts the
//    IP bucket for /api/* requests that carry NO session cookie, so
//    a request definitely has no session. Health paths
//    (/api/health/live, /api/health/ready, /api/health) are never
//    counted, and /api/agent/* is never counted here: the agent
//    guard owns agent limits (per-token + aggregate per account).
// 2. Account hook, registered AFTER registerAuthHooks. It counts
//    the account bucket when the session hook set a principal, and
//    skips everything else (including agent principals, whose
//    limits the agent guard already enforced).
// 3. Unverified-session counting (AD-1188, amending AD-40): the
//    session hook counts a request carrying a session cookie that
//    does not verify into the IP bucket, through
//    createUnverifiedSessionIpCounter wired in app.ts. The former
//    gap (such a request counted by NEITHER bucket) is closed:
//    the IP hook counts requests without a cookie, the session
//    hook counts requests with an unverifiable cookie, and the
//    account hook counts requests with a verified principal, so
//    exactly one bucket applies per request. When the IP bucket
//    is full such a request is answered 429, like any other
//    sessionless request over the limit.
//
// Upload (20/min per account) and export/backup (5/10 min per
// account) limits from section 6.5 have constants in values.ts
// but no routes yet in this codebase, so there is nothing to wire
// for them here; the counting helpers land with those routes.

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import type { AuthStore } from '../auth/store.js';
import { clientIp } from '../auth/crypto.js';
import {
  getAgentPrincipal,
  getPrincipal,
  parseSessionCookieId,
} from './auth-hook.js';
import {
  checkAndCountGeneralApiLimit,
  sendRateLimited,
} from './rate-limit.js';

export interface GeneralRateLimitDeps {
  auth: AuthContext;
}

// Request path without the query string (Fastify request.url
// carries both).
function requestPath(request: FastifyRequest): string {
  const url = request.url;
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

function isHealthPath(path: string): boolean {
  return path === '/api/health' || path.startsWith('/api/health/');
}

function isAgentPath(path: string): boolean {
  return path === '/api/agent' || path.startsWith('/api/agent/');
}

function storeOf(auth: AuthContext): AuthStore | null {
  return auth.store;
}

// Pre-session hook: count the IP bucket for requests that carry no
// session cookie. On the limit, answer 429 with Retry-After (no
// X-RateLimit-* headers, section 6.5) and stop the request before
// it reaches the session hook. A missing store or secret fails
// closed with 503 through checkAndCountGeneralApiLimit.
export function createGeneralApiIpRateLimitPreHandler(deps: GeneralRateLimitDeps) {
  const { auth } = deps;
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const store = storeOf(auth);
    if (store === null) {
      return;
    }
    const path = requestPath(request);
    if (!isApiPath(path) || isHealthPath(path) || isAgentPath(path)) {
      return;
    }
    if (parseSessionCookieId(request) !== undefined) {
      // A cookie is present: the account hook counts this request
      // when the session verifies, and the session hook counts it
      // into the IP bucket when it does not verify (AD-1188).
      return;
    }
    const decision = await checkAndCountGeneralApiLimit({
      store,
      userId: undefined,
      ip: clientIp(request, auth.trustProxy),
      authSecret: auth.authSecret,
      nowMs: auth.clock(),
    });
    if (!decision.allowed) {
      sendRateLimited(reply, request.id, decision.retryAfterSeconds);
    }
  };
}

// AD-1188 counter for the session hook: count a request whose
// session cookie fails verification into the IP bucket (60/min).
// Returns true when the request is within the bucket, false when
// the bucket is exhausted (the session hook then answers 429
// instead of 401). The session hook invokes it only when a
// session cookie was present but did not verify; requests
// without a cookie were already counted by the IP hook, so
// exactly one bucket applies per request. A missing store means
// no counting and no blocking (the IP hook's store-null
// behavior); a missing secret or database failure fails closed
// with 503 through checkAndCountGeneralApiLimit, the same as
// the IP hook.
export function createUnverifiedSessionIpCounter(deps: GeneralRateLimitDeps) {
  const { auth } = deps;
  return async (request: FastifyRequest): Promise<boolean> => {
    const store = storeOf(auth);
    if (store === null) {
      return true;
    }
    const decision = await checkAndCountGeneralApiLimit({
      store,
      userId: undefined,
      ip: clientIp(request, auth.trustProxy),
      authSecret: auth.authSecret,
      nowMs: auth.clock(),
    });
    return decision.allowed;
  };
}

// Post-session hook: count the account bucket for requests with a
// verified session principal. Agent principals are skipped (the
// agent guard already counted per-token + aggregate). On the limit,
// answer 429 with Retry-After.
export function createGeneralApiAccountRateLimitPreHandler(deps: GeneralRateLimitDeps) {
  const { auth } = deps;
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const store = storeOf(auth);
    if (store === null) {
      return;
    }
    const principal = getPrincipal(request);
    if (principal === undefined || getAgentPrincipal(request) !== undefined) {
      return;
    }
    const path = requestPath(request);
    if (!isApiPath(path) || isHealthPath(path) || isAgentPath(path)) {
      return;
    }
    const decision = await checkAndCountGeneralApiLimit({
      store,
      userId: principal.userId,
      ip: clientIp(request, auth.trustProxy),
      authSecret: auth.authSecret,
      nowMs: auth.clock(),
    });
    if (!decision.allowed) {
      sendRateLimited(reply, request.id, decision.retryAfterSeconds);
    }
  };
}
