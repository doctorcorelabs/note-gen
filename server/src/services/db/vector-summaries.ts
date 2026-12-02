// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Handler for one read kind: vector.summaries.
//
// Upstream: getVectorIndexSummaries. One summary per indexed source:
// sourceType, sourceId, and the newest chunk updatedAt. The fork
// splits the upstream filename (article:, record:, canvas: plus id)
// into typed columns; the service maps back for legacy readers, and
// no embedding is ever returned. Order is sourceType ascending then
// sourceId ascending, a deterministic order the upstream query does
// not fix. The query is scoped to the workspace id from the handler
// context; the workspace id is never an operation field.
//
// DA-08-11: the summary list takes the optional cursor and limit of
// the conversations.list convention (default 50, clamp 1..200; a
// malformed cursor answers 400 invalid_cursor, an invalid limit
// 400 invalid_limit). The cursor is "<sourceType>:<sourceId>" for
// the last summary the caller saw; summaries are ordered by
// sourceType then sourceId, so the next page continues exactly
// after it. Without a limit the GROUP BY ran over every chunk in
// the workspace. The cursor and limit helpers are local to this
// file, following the conversations.list precedent: handler files
// import no shared helper.
//
// The catalog mirror types are declared locally because the emit
// build (rootDir src) cannot import type files from the frontend
// tree.
//
// This file stands alone: it imports only trunk modules (the Drizzle
// schema accessor, the canonical error type, drizzle-orm). It imports
// no other handler file and no shared helper.

import { and, asc, eq, gt, max, or, type SQL } from 'drizzle-orm';
import { ApiError } from '../../plugins/envelope.js';
import { vectorChunks, type Database } from '../../db/index.js';

export const HANDLER_KIND = 'vector.summaries' as const;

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
  cursor?: string;
  limit?: number;
}

export type KnowledgeSourceType = 'article' | 'record' | 'canvas';

export interface VectorIndexSummary {
  sourceType: KnowledgeSourceType;
  sourceId: string;
  updatedAt: number;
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

const SOURCE_TYPES = new Set(['article', 'record', 'canvas']);

interface CursorPosition {
  sourceType: string;
  sourceId: string;
}

function parseCursor(cursor: string): CursorPosition {
  const split = cursor.indexOf(':');
  if (split <= 0) {
    throw new ApiError(400, 'invalid_cursor', 'The pagination cursor is not valid.');
  }
  const sourceType = cursor.slice(0, split);
  const sourceId = cursor.slice(split + 1);
  if (!SOURCE_TYPES.has(sourceType) || sourceId.length === 0) {
    throw new ApiError(400, 'invalid_cursor', 'The pagination cursor is not valid.');
  }
  return { sourceType, sourceId };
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
    if (key !== 'kind' && key !== 'cursor' && key !== 'limit') {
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
): Promise<readonly VectorIndexSummary[]> {
  validate(op);
  const limit = clampLimit(op.limit);
  const position = op.cursor === undefined ? null : parseCursor(op.cursor);
  const conditions: SQL[] = [eq(vectorChunks.workspaceId, ctx.workspaceId)];
  if (position !== null) {
    const after = or(
      gt(vectorChunks.sourceType, position.sourceType),
      and(
        eq(vectorChunks.sourceType, position.sourceType),
        gt(vectorChunks.sourceId, position.sourceId),
      ),
    );
    if (after !== undefined) {
      conditions.push(after);
    }
  }
  const rows = await ctx.tx
    .select({
      sourceType: vectorChunks.sourceType,
      sourceId: vectorChunks.sourceId,
      updatedAt: max(vectorChunks.updatedAt),
    })
    .from(vectorChunks)
    .where(and(...conditions))
    .groupBy(vectorChunks.sourceType, vectorChunks.sourceId)
    .orderBy(asc(vectorChunks.sourceType), asc(vectorChunks.sourceId))
    .limit(limit);
  const summaries: VectorIndexSummary[] = [];
  for (const row of rows) {
    if (row.updatedAt !== null) {
      summaries.push({
        sourceType: row.sourceType as KnowledgeSourceType,
        sourceId: row.sourceId,
        updatedAt: row.updatedAt.getTime(),
      });
    }
  }
  return summaries;
}
