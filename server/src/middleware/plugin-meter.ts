// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// D-4 rate-limit meter for the E3 plugin endpoints (desain E3
// seksi 6 R7 and 9; AD-1192 D-4; AD-1160 D-8). The meter attaches
// to the storage, package, workspace-notes, and
// workspace-attachments routes as a route-level preHandler AFTER
// the kill-switch preHandler and BEFORE the handler, plus a
// route-level onSend hook for egress. It counts every metered
// call against the D-4 ceilings (60/min per plugin, 240/min per
// workspace, fixed 60-second window, Retry-After 60) and every
// response byte against the egress ceilings (20 MiB/min per
// plugin, 80 MiB/min per workspace). A denial answers 429
// rate_limited with Retry-After; the client maps that to
// RuntimeFailure (AD-1160 D-8: the broker maps any
// non-PluginError to RuntimeFailure, and the invoke handlers
// throw a plain Error carrying the envelope code, so no client
// change is needed for the mapping).
//
// Buckets are the generic plugin_meter scopes in
// middleware/rate-limit.ts, NOT the plugin_proxy scopes: E3
// calls are not proxy fetches, so they must not share the proxy
// buckets (see the helper comment there for the E4 merge
// question). Counting follows the same atomic
// increment-and-check discipline as the setup scope and the
// proxy helpers, so concurrent requests cannot overshoot by
// more than the increment race the store already accepts.
//
// Keys: the plugin key is the pluginId carried by the request
// (path param for storage/package, query for GET workspace
// routes, body field for workspace mutations). The workspace
// key is the session workspace UUID from the identity resolver
// when it resolves, and the user id otherwise. The workspace
// key is a fairness bucket only, never an authorization
// decision: the handler stays the authority on identity (404
// generic when there is no workspace, 503 when the resolver is
// not wired). Falling back to the user id can only aggregate
// more strictly, never more loosely, and the meter never throws
// for an identity failure. The opaque client workspaceId is
// never used as a meter key: it is F4-unstable and untrusted as
// a selector (desain E3 seksi 2.5 butir 6 and 3.7 butir 2).
//
// Absent meter: the meter is an optional route dep. Production
// registration adapters always supply it (built from
// ctx.auth); direct route registration without it (the S1/S2
// route specs) runs unmetered, the same precedent as the
// optional checkFuzzyRateLimit in the search routes. A null
// auth store also skips counting without blocking, the
// general-rate-limit precedent: without a store there is no
// bucket to count into. A missing auth secret or a database
// failure fails closed with 503 through the counting helpers,
// the same as every other rate-limit helper.
//
// Egress: the onSend hook counts the serialized response bytes.
// Streams are not counted (their length is unknown before
// send); no E3 route streams. When the egress budget is
// exhausted the hook drops the body and answers 429 with
// Retry-After, the proxy discipline (the proxy drops the body
// too). An egress counting failure lets the already-computed
// response through uncounted: the request-count preHandler
// already gated the request, and turning a computed response
// into a 503 over a meter failure would be a louder failure
// than the meter justifies.

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import type { SessionPrincipal } from './auth-hook.js';
import { getPrincipal } from './auth-hook.js';
import { errorEnvelope } from '../plugins/envelope.js';
import type { WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';
import {
  checkAndCountPluginMeteredCall,
  checkAndCountPluginMeteredEgress,
  sendRateLimited,
} from './rate-limit.js';

export interface PluginMeterDeps {
  // Auth context from registration (ctx.auth). Undefined in
  // direct-registration tests; the meter then skips counting.
  auth?: AuthContext;
  // Session-to-workspace identity resolver, built from the
  // same Drizzle handle as the routes. Undefined when no
  // DATABASE_URL is configured; the workspace key then falls
  // back to the user id.
  resolveIdentity?: WorkspaceIdentityResolver;
}

export interface PluginMeter {
  // On denial the preHandler returns the reply (not void):
  // Fastify awaits its completion before running the handler,
  // which is what stops the handler after a 429 send on a
  // route that also carries the async onSend hook below.
  preHandler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  onSend: (
    request: FastifyRequest,
    reply: FastifyReply,
    payload: unknown,
    done: (error: Error | null, payload?: unknown) => void,
  ) => void;
}

interface PluginMeterKeys {
  pluginId: string;
  workspaceId: string;
}

// Keys stashed by the preHandler for the onSend hook of the
// same request. A WeakMap keyed by the request object: no
// cross-request leakage, no cleanup to forget.
const meterKeysByRequest = new WeakMap<FastifyRequest, PluginMeterKeys>();

// The pluginId travels in the path for storage/package, in the
// query for GET workspace routes, and in the body for workspace
// mutations. The first non-empty string wins. No pluginId means
// the handler will answer 400; the meter does not invent a key
// for a request that cannot be attributed to a plugin.
function extractPluginId(request: FastifyRequest): string | undefined {
  const params = request.params as Record<string, unknown> | undefined;
  const fromParams = params?.['pluginId'];
  if (typeof fromParams === 'string' && fromParams !== '') {
    return fromParams;
  }
  const query = request.query as Record<string, unknown> | undefined;
  const fromQuery = query?.['pluginId'];
  if (typeof fromQuery === 'string' && fromQuery !== '') {
    return fromQuery;
  }
  const body = request.body as Record<string, unknown> | undefined;
  const fromBody = body?.['pluginId'];
  if (typeof fromBody === 'string' && fromBody !== '') {
    return fromBody;
  }
  return undefined;
}

// Session workspace UUID when it resolves, else the user id.
// The ws:/user: prefixes keep the two fallback shapes from
// ever colliding in one bucket namespace.
async function resolveWorkspaceKey(
  resolveIdentity: WorkspaceIdentityResolver | undefined,
  principal: SessionPrincipal,
): Promise<string> {
  if (resolveIdentity !== undefined) {
    try {
      const identity = await resolveIdentity(principal);
      if (identity !== null && identity.workspaceId !== '') {
        return `ws:${identity.workspaceId}`;
      }
    } catch {
      // Identity failure is the handler's problem, not the
      // meter's: fall through to the user fallback below.
    }
  }
  return `user:${principal.userId}`;
}

function responseByteLength(payload: unknown): number | undefined {
  if (typeof payload === 'string') {
    return Buffer.byteLength(payload, 'utf8');
  }
  if (Buffer.isBuffer(payload)) {
    return payload.length;
  }
  // Streams and anything else: length unknown before send,
  // not counted. No E3 route streams.
  return undefined;
}

export function createPluginMeter(deps: PluginMeterDeps): PluginMeter {
  const store = deps.auth?.store ?? null;
  const authSecret = deps.auth?.authSecret;
  const nowMs = (): number => deps.auth?.clock() ?? Date.now();

  const preHandler = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<unknown> => {
    if (store === null) {
      return;
    }
    const principal = getPrincipal(request);
    if (principal === undefined) {
      // The auth hook already answered 401 before any route
      // preHandler runs; nothing to meter without a principal.
      return;
    }
    const pluginId = extractPluginId(request);
    if (pluginId === undefined) {
      // Unattributable request; the handler answers 400. The
      // general API limiter still counts it.
      return;
    }
    const workspaceId = await resolveWorkspaceKey(deps.resolveIdentity, principal);
    meterKeysByRequest.set(request, { pluginId, workspaceId });
    const decision = await checkAndCountPluginMeteredCall({
      store,
      pluginId,
      workspaceId,
      authSecret,
      nowMs: nowMs(),
    });
    if (!decision.allowed) {
      sendRateLimited(reply, request.id, decision.retryAfterSeconds);
      // Return the reply so Fastify awaits its completion
      // before running the handler: reply.sent only becomes
      // true after the raw response ends, and this route also
      // carries the async onSend hook below, so send() alone
      // does not stop the handler (the handler would run and
      // send a second response). Returning the reply is the
      // documented Fastify way to stop the lifecycle here.
      return reply;
    }
  };

  const onSend = (
    request: FastifyRequest,
    reply: FastifyReply,
    payload: unknown,
    done: (error: Error | null, payload?: unknown) => void,
  ): void => {
    void (async () => {
      try {
        const keys = meterKeysByRequest.get(request);
        const bytes = responseByteLength(payload);
        if (store === null || keys === undefined || bytes === undefined) {
          done(null, payload);
          return;
        }
        const decision = await checkAndCountPluginMeteredEgress({
          store,
          pluginId: keys.pluginId,
          workspaceId: keys.workspaceId,
          responseBytes: bytes,
          authSecret,
          nowMs: nowMs(),
        });
        if (!decision.allowed) {
          reply.code(429).header('Retry-After', String(Math.max(1, Math.floor(decision.retryAfterSeconds))));
          done(
            null,
            JSON.stringify(errorEnvelope('rate_limited', 'Too many requests.', request.id, { retryable: true })),
          );
          return;
        }
        done(null, payload);
      } catch {
        // Egress counting failure: let the already-computed
        // response through uncounted (see the header note).
        done(null, payload);
      }
    })();
  };

  return { preHandler, onSend };
}
