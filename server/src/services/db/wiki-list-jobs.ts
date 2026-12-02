// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Handler for one read kind: wiki.listJobs.
//
// Upstream: listWikiJobs. Read only; the job engine is W2. All jobs
// for one context, ordered by readyAt ascending as upstream, with id
// ascending as the deterministic tiebreak. A null readyAt sorts last
// (Postgres ASC default), so a job whose ready time was never set
// still lists, after every timed job. contextId is an opaque
// context key (A13): the handler always applies both the workspace
// predicate from the session and the context predicate from the
// operation.
//
// DA-08-11: the list takes the optional cursor and limit of the
// conversations.list convention (default 50, clamp 1..200; a
// malformed cursor answers 400 invalid_cursor, an invalid limit
// 400 invalid_limit). The cursor is "<readyAtMs>:<id>" for a timed
// job, or "null:<id>" for a job with no ready time; it is derived
// from the last row the caller saw. Without a limit the read is
// still bounded at the default, so a large context no longer loads
// every job row plus every payload in one call. The cursor and
// limit helpers are local to this file, following the
// conversations.list precedent: handler files import no shared
// helper. The timestamp bucket ([at, next) with the id tiebreak)
// follows the same precedent: Postgres timestamps carry
// microseconds, but the cursor carries milliseconds, so an exact
// equality on the timestamp would miss rows whose microseconds are
// nonzero. A null readyAt sorts after every timed row, so the
// after-position for a timed cursor also includes the null rows.
//
// The catalog mirror types are declared locally because the emit
// build (rootDir src) cannot import type files from the frontend
// tree.
//
// This file stands alone: it imports only trunk modules (the Drizzle
// schema accessor, the canonical error type, drizzle-orm). It imports
// no other handler file and no shared helper.

import { and, asc, eq, gte, gt, isNull, lt, or, type SQL } from 'drizzle-orm';
import { ApiError } from '../../plugins/envelope.js';
import { wikiJobs, type Database } from '../../db/index.js';

export const HANDLER_KIND = 'wiki.listJobs' as const;

export type DbTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface HandlerContext {
  tx: DbTransaction;
  workspaceId: string;
  userId: string;
  requestId: string;
  transactionId: string | null;
}

export interface HandlerOperation {
  kind: typeof HANDLER_KIND;
  contextId: string;
  cursor?: string;
  limit?: number;
}

export interface WikiJob {
  id: string;
  contextId: string;
  sourceKey: string;
  kind: 'source' | 'topic';
  inputHash: string;
  status: 'pending' | 'running' | 'failed' | 'paused';
  stage: string;
  attempts: number;
  readyAt: number;
  updatedAt: number;
  error: string | null;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return 50;
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new ApiError(400, 'invalid_limit', 'The pagination limit is not valid.');
  }
  return Math.min(limit, 200);
}

interface CursorPosition {
  readyAtMs: number | null;
  id: string;
}

function parseCursor(cursor: string): CursorPosition {
  const split = cursor.indexOf(':');
  if (split <= 0) {
    throw new ApiError(400, 'invalid_cursor', 'The pagination cursor is not valid.');
  }
  const atText = cursor.slice(0, split);
  const id = cursor.slice(split + 1);
  if (id.length === 0) {
    throw new ApiError(400, 'invalid_cursor', 'The pagination cursor is not valid.');
  }
  if (atText === 'null') {
    return { readyAtMs: null, id };
  }
  const readyAtMs = Number(atText);
  if (!Number.isSafeInteger(readyAtMs)) {
    throw new ApiError(400, 'invalid_cursor', 'The pagination cursor is not valid.');
  }
  return { readyAtMs, id };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validate(op: unknown): asserts op is HandlerOperation {
  if (!isRecord(op)) {
    throw ApiError.validation('Request validation failed.', {
      fields: [{ field: 'operation', issue: 'must be an object' }],
    });
  }
  for (const key of Object.keys(op)) {
    if (key !== 'kind' && key !== 'contextId' && key !== 'cursor' && key !== 'limit') {
      throw ApiError.validation('Request validation failed.', {
        fields: [{ field: key, issue: 'unknown field' }],
      });
    }
  }
  if (op.kind !== HANDLER_KIND) {
    throw ApiError.validation('Request validation failed.', {
      fields: [{ field: 'kind', issue: 'must match the handler kind' }],
    });
  }
  if (typeof op.contextId !== 'string') {
    throw ApiError.validation('Request validation failed.', {
      fields: [{ field: 'contextId', issue: 'must be a string' }],
    });
  }
  if (op.cursor !== undefined && typeof op.cursor !== 'string') {
    throw ApiError.validation('Request validation failed.', {
      fields: [{ field: 'cursor', issue: 'must be a string' }],
    });
  }
  if (op.cursor !== undefined) {
    parseCursor(op.cursor);
  }
  if (op.limit !== undefined && typeof op.limit !== 'number') {
    throw ApiError.validation('Request validation failed.', {
      fields: [{ field: 'limit', issue: 'must be a number' }],
    });
  }
  if (op.limit !== undefined) {
    clampLimit(op.limit);
  }
}

export async function handle(
  ctx: HandlerContext,
  op: unknown,
): Promise<readonly WikiJob[]> {
  validate(op);
  const limit = clampLimit(op.limit);
  const position = op.cursor === undefined ? null : parseCursor(op.cursor);
  const conditions: SQL[] = [
    eq(wikiJobs.workspaceId, ctx.workspaceId),
    eq(wikiJobs.contextId, op.contextId),
  ];
  if (position !== null) {
    if (position.readyAtMs === null) {
      const after = and(isNull(wikiJobs.readyAt), gt(wikiJobs.id, position.id));
      if (after !== undefined) {
        conditions.push(after);
      }
    } else {
      const at = new Date(position.readyAtMs);
      const next = new Date(position.readyAtMs + 1);
      const parts: SQL[] = [];
      const later = gte(wikiJobs.readyAt, next);
      if (later !== undefined) {
        parts.push(later);
      }
      const sameBucket = and(
        gte(wikiJobs.readyAt, at),
        lt(wikiJobs.readyAt, next),
        gt(wikiJobs.id, position.id),
      );
      if (sameBucket !== undefined) {
        parts.push(sameBucket);
      }
      const nulls = isNull(wikiJobs.readyAt);
      if (nulls !== undefined) {
        parts.push(nulls);
      }
      const after = or(...parts);
      if (after !== undefined) {
        conditions.push(after);
      }
    }
  }
  const rows = await ctx.tx
    .select()
    .from(wikiJobs)
    .where(and(...conditions))
    .orderBy(asc(wikiJobs.readyAt), asc(wikiJobs.id))
    .limit(limit);
  return rows.map((row) => row.payload as unknown as WikiJob);
}
