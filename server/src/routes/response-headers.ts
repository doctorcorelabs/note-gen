// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Shared response-header helpers for auth routes (DA-02-F17,
// DA-03-F06). Every auth handler that returns a secret-derived or
// credential-bearing response must call noStore(reply) first, so
// the envelope carries Cache-Control: no-store on success and on
// every error the handler itself throws. The helper is the single
// place the header is spelled; auth route files must not keep
// their own copies.
import type { FastifyReply } from 'fastify';

// Marks a response as uncacheable: no proxy or browser may store
// the body, which may contain a session id, a CSRF token, or a
// credential-bearing error envelope. Called first in the handler
// so even a validation error raised later in the same handler
// answers with the header already set.
export function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
}
