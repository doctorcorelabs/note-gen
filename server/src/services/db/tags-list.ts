// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Handler for one read kind: tags.list.
//
// Upstream: getTags. Order is sortOrder ascending, then id ascending.
// This is the only kind that fills the total field (D-09): total
// counts distinct non-deleted marks in the tag subtree, where a
// subtree is the tag itself plus every tag whose name starts with
// the parent name followed by a slash. Membership is the union of a
// mark primary tag and its rows in the join table, exactly mirroring
// the upstream membership CTE over marks plus record_tag_metadata.
// Deleted marks never count.
//
// DA-08-11: the counts are aggregated in the database instead of
// in code. The handler used to load every mark row, every mark-tag
// link, and every note tag in the workspace, then fold them in
// JavaScript. Now each tag costs two indexed count queries (one
// subtree total over live marks, one direct total over all marks),
// plus one GROUP BY over notes and the tag load itself: 2N+2
// queries, and no row is ever loaded to be counted. The subtree
// membership is still computed from the loaded tag names with the
// same prefix rule, so a name containing a LIKE wildcard cannot
// over-match; only the mark counting moved into SQL. A mark that
// is both primary-tagged and linked to the same tag counts once
// (countDistinct), exactly as the old set fold did. No raw SQL
// string is used.
//
// This file stands alone: it imports only trunk modules (the Drizzle
// schema accessor, the canonical error type, drizzle-orm). It imports
// no other handler file and no shared helper.

import { and, asc, count, countDistinct, eq, exists, inArray, isNull, or } from 'drizzle-orm';
import { ApiError } from '../../plugins/envelope.js';
import { markTags, marks, notes, tags, type Database } from '../../db/index.js';

export const HANDLER_KIND = 'tags.list' as const;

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
}

export interface TagRow {
  id: number;
  name: string;
  isLocked: boolean;
  isPin: boolean;
  sortOrder: number;
  total: number;
  // DA-6 TAG-04: direct usage for the delete dialog - distinct
  // marks referencing this tag itself (membership or primary,
  // soft-deleted included, mirroring the tags.delete in-use rule)
  // and notes referencing this tag. `total` above stays the
  // subtree badge count; the two definitions answer different
  // questions and are no longer conflated.
  directTotal: number;
  noteCount: number;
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
    if (key !== 'kind') {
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
}

function tagPathMatches(name: string, parent: string): boolean {
  return name === parent || name.startsWith(`${parent}/`);
}

export async function handle(ctx: HandlerContext, op: unknown): Promise<readonly TagRow[]> {
  validate(op);
  const tagRows = await ctx.tx
    .select()
    .from(tags)
    .where(eq(tags.workspaceId, ctx.workspaceId))
    .orderBy(asc(tags.sortOrder), asc(tags.id));
  if (tagRows.length === 0) {
    return [];
  }
  const noteRows = await ctx.tx
    .select({ tagId: notes.tagId, n: count() })
    .from(notes)
    .where(eq(notes.workspaceId, ctx.workspaceId))
    .groupBy(notes.tagId);
  const notesByTag = new Map(noteRows.map((row) => [row.tagId, Number(row.n)]));
  const rows: TagRow[] = [];
  for (const tag of tagRows) {
    const subtreeIds = tagRows
      .filter((child) => tagPathMatches(child.name, tag.name))
      .map((child) => child.id);
    const totalRows = await ctx.tx
      .select({ n: countDistinct(marks.id) })
      .from(marks)
      .where(
        and(
          eq(marks.workspaceId, ctx.workspaceId),
          isNull(marks.deletedAt),
          or(
            inArray(marks.tagId, subtreeIds),
            exists(
              ctx.tx
                .select({ markId: markTags.markId })
                .from(markTags)
                .where(
                  and(
                    eq(markTags.markId, marks.id),
                    eq(markTags.workspaceId, ctx.workspaceId),
                    inArray(markTags.tagId, subtreeIds),
                  ),
                ),
            ),
          ),
        ),
      );
    const directRows = await ctx.tx
      .select({ n: countDistinct(marks.id) })
      .from(marks)
      .where(
        and(
          eq(marks.workspaceId, ctx.workspaceId),
          // DA-6 TAG-04: direct counts include soft-deleted marks,
          // exactly like the tags.delete in-use rule, so there is no
          // deletedAt filter here (the live-only set above stays the
          // badge `total` basis).
          or(
            eq(marks.tagId, tag.id),
            exists(
              ctx.tx
                .select({ markId: markTags.markId })
                .from(markTags)
                .where(
                  and(
                    eq(markTags.markId, marks.id),
                    eq(markTags.workspaceId, ctx.workspaceId),
                    eq(markTags.tagId, tag.id),
                  ),
                ),
            ),
          ),
        ),
      );
    rows.push({
      id: tag.id,
      name: tag.name,
      isLocked: tag.isLocked,
      isPin: tag.isPin,
      sortOrder: tag.sortOrder,
      total: Number(totalRows[0]?.n ?? 0),
      directTotal: Number(directRows[0]?.n ?? 0),
      noteCount: notesByTag.get(tag.id) ?? 0,
    });
  }
  return rows;
}
