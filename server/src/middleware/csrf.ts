// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// CSRF verification: the VerifyCsrfTokenFn implementation that
// buildApp injects into the frozen auth hook (middleware/auth-hook.ts,
// AD-40). The header value (X-CSRF-Token) is hashed with SHA-256 and
// compared in constant time against the csrf_token_hash stored on
// the session row (desain-auth.md section 5.2). A missing header, an
// unknown session row, an ownership mismatch, an epoch mismatch, or
// an expired session all answer false: the hook turns false into the
// generic 403 csrf_invalid, and the session check that ran first
// already separates "cannot verify" (503) from "invalid token".
//
// DA-02-F09: a missing store or a database failure THROWS 503
// service_unavailable instead of answering false. "Cannot verify"
// is not "invalid token": the session verifier already throws 503
// for the same condition, and a 403 csrf_invalid during a database
// outage misreports the failure as a token problem.

import type { FastifyRequest } from 'fastify';
import { ApiError } from '../plugins/envelope.js';
import type { AuthContext } from '../auth/context.js';
import { deriveCsrfToken, hashToken, safeEqual } from '../auth/crypto.js';
import { SESSION_IDLE_MS } from '../auth/values.js';
import { readCsrfTokenHeader, type SessionPrincipal, type VerifyCsrfTokenFn } from './auth-hook.js';

export function createCsrfVerifier(context: AuthContext): VerifyCsrfTokenFn {
  return async (request: FastifyRequest, principal: SessionPrincipal): Promise<boolean> => {
    const token = readCsrfTokenHeader(request);
    if (token === undefined) {
      return false;
    }
    const store = context.store;
    if (store === null) {
      throw ApiError.serviceUnavailable('The database is not available.');
    }
    let row;
    try {
      row = await store.findSessionById(principal.sessionId);
    } catch {
      throw ApiError.serviceUnavailable('The database is not available.');
    }
    if (row === null || row.userId !== principal.userId) {
      return false;
    }
    if (principal.credentialEpoch !== undefined && row.credentialEpoch !== principal.credentialEpoch) {
      return false;
    }
    // DA-02-F09: re-check expiry, like loadSessionAndUser. The row
    // is already loaded; a session that expired between the hook
    // and this check must not authorize the mutation.
    const nowMs = context.clock();
    if (nowMs > row.absoluteExpiresAt.getTime()) {
      return false;
    }
    if (nowMs - row.lastSeenAt.getTime() > SESSION_IDLE_MS) {
      return false;
    }
    return safeEqual(hashToken(token), row.csrfTokenHash);
  };
}

export function csrfTokenForSession(sessionHash: string, authSecret: string | undefined): string | null {
  if (authSecret === undefined || authSecret === '') {
    return null;
  }
  return deriveCsrfToken(sessionHash, authSecret);
}
