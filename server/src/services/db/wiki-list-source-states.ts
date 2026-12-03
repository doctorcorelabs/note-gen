// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Handler for one read kind: wiki.listSourceStates.
//
// Upstream: listWikiSourceStates. All source states for one context,
// each payload returned as stored. Order is stableId ascending, a
// deterministic order the upstream query does not fix. contextId is
// an opaque context key (A13): the handler never assumes it equals
// the workspace, and always applies both the workspace predicate
// from the session and the context predicate from the operation.
//
// DA-08-11: the list takes the optional cursor and limit of the
// conversations.list convention (default 50, clamp 1..200; a
// malformed cursor answers 400 invalid_cursor, an invalid limit
// 400 invalid_limit). The cursor is the stableId of the last row
// the caller saw; rows are ordered by stableId, so the next page
// continues exactly after it. Without a limit the read is still
// bounded at the default, so a large context no longer loads every
// source state row plus every payload in one call. The cursor and
// limit helpers are local to this file, following the
// conversations.list precedent: handler files import no shared
// helper.
//
// The catalog mirror types are declared locally because the emit
// build (rootDir src) cannot import type files from the frontend
// tree.
//
// This file stands alone: it imports only trunk modules (the Drizzle
// schema accessor, the canonical error type, drizzle-orm). It imports
// no other handler file and no shared helper.

import { and, asc, eq, gt } from 'drizzle-orm';
import { ApiError } from '../../plugins/envelope.js';
import { wikiSources, type Database } from '../../db/index.js';

export const HANDLER_KIND = 'wiki.listSourceStates' as const;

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

export type KnowledgeSourceType = 'article' | 'record' | 'canvas';

export interface KnowledgeLocator {
  filePath?: string;
  markId?: number;
  tagId?: number;
  tagIds?: number[];
  canvasId?: string;
  nodeIds?: string[];
}

export type WikiSyncDomain = 'library' | 'account-data';

export interface WikiSourceReference {
  sourceKey: string;
  stableId: string;
  sourceType: KnowledgeSourceType;
  title: string;
  contentHash: string;
  locator: KnowledgeLocator;
  syncDomain: WikiSyncDomain;
  remoteVersion?: string;
  tagKeys?: string[];
}

export type WikiSourceStatus =
  | 'pending'
  | 'processing'
  | 'ready'
  | 'failed'
  | 'deleted'
  | 'excluded'
  | 'unavailable';

export interface WikiSourceState {
  contextId: string;
  stableId: string;
  sourceKey: string;
  sourceType: KnowledgeSourceType;
  source: WikiSourceReference;
  contentHash: string;
  status: WikiSourceStatus;
  revisionId: string | null;
  version: number;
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

function parseCursor(cursor: string): string {
  if (cursor.length === 0) {
    throw new ApiError(400, 'invalid_cursor', 'The pagination cursor is not valid.');
  }
  return cursor;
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
): Promise<readonly WikiSourceState[]> {
  validate(op);
  const limit = clampLimit(op.limit);
  const cursor = op.cursor === undefined ? undefined : parseCursor(op.cursor);
  const conditions = [
    eq(wikiSources.workspaceId, ctx.workspaceId),
    eq(wikiSources.contextId, op.contextId),
  ];
  if (cursor !== undefined) {
    conditions.push(gt(wikiSources.stableId, cursor));
  }
  const rows = await ctx.tx
    .select()
    .from(wikiSources)
    .where(and(...conditions))
    .orderBy(asc(wikiSources.stableId))
    .limit(limit);
  return rows.map((row) => row.payload as unknown as WikiSourceState);
}
