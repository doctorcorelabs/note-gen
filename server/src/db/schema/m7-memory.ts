// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Wave M7: memories, memory jobs, memory policies.
//
// Source: fase1/desain-sql-adapter.md section 1.2 (V1-03), wave M7.
// memories.id stays text because the upstream id generator was not
// verified to produce UUIDs (V1-03 assumption A5); the server uses a UUID
// string when the client sends no id. The embedding column is JSON text
// per AD-10, same as vector_chunks.
//
// DA-07-19: the id has no database default, so the server is the only
// id generator. When the memories.create handler is built in Fase 2
// (it is still a 410 stub), the UUID must be generated in exactly one
// place in that handler: generate server-side when the client sends no
// id, keep the client id when one is sent, and cover both branches with
// a test. Until then the contract is documented intent, not verified
// behavior.
//
// memory_policies defaults follow the upstream seed in
// src/db/memory-policy.ts at HEAD 4dcaa3f: use_memories, generate_memories,
// and exclude_external_context are all seeded true, with defaults_version
// 1 on the seeded row. The column default for defaults_version stays 0
// per V1-03; the bootstrap seed, not the column default, carries the
// value 1. generation_started_at is null when generation never started,
// which is the Postgres form of the upstream integer 0.

import { desc, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users, workspaces } from './m1-foundation.js';
import { conversations } from './m3-conversations.js';

export const memories = pgTable(
  'memories',
  {
    id: text('id').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    // JSON array of numbers as text (AD-10). Never sent to clients.
    embedding: text('embedding'),
    category: text('category').notNull(),
    kind: text('kind').notNull().default('fact'),
    scopeType: text('scope_type').notNull().default('global'),
    scopeId: text('scope_id'),
    applyMode: text('apply_mode').notNull().default('relevant'),
    status: text('status').notNull().default('active'),
    origin: text('origin').notNull().default('manual'),
    confidence: doublePrecision('confidence').notNull().default(1),
    conflictKey: text('conflict_key'),
    embeddingModel: text('embedding_model'),
    embeddingDimensions: integer('embedding_dimensions'),
    indexingStatus: text('indexing_status').notNull().default('pending'),
    sensitivity: text('sensitivity').notNull().default('normal'),
    lastRecallReason: text('last_recall_reason'),
    // Logical reference to another memory row, deliberately without a
    // foreign key.
    replacedId: text('replaced_id'),
    accessCount: integer('access_count').notNull().default(0),
    lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true, mode: 'date' }),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check('memories_category_check', sql`${t.category} IN ('preference', 'memory')`),
    // DA-07-11: value sets from src/services/db/memories-create.ts
    // (kind, scopeType, applyMode, status, origin, sensitivity).
    check(
      'memories_kind_check',
      sql`${t.kind} IN ('preference', 'fact', 'experience', 'decision')`,
    ),
    check('memories_scope_type_check', sql`${t.scopeType} IN ('global', 'workspace')`),
    check('memories_apply_mode_check', sql`${t.applyMode} IN ('always', 'relevant')`),
    check(
      'memories_status_check',
      sql`${t.status} IN ('active', 'pending', 'archived')`,
    ),
    check(
      'memories_origin_check',
      sql`${t.origin} IN ('manual', 'explicit_chat', 'auto_chat')`,
    ),
    check(
      'memories_sensitivity_check',
      sql`${t.sensitivity} IN ('normal', 'suspected_sensitive')`,
    ),
    check('memories_confidence_check', sql`${t.confidence} >= 0 AND ${t.confidence} <= 1`),
    check(
      'memories_embedding_dimensions_check',
      sql`${t.embeddingDimensions} > 0`,
    ),
    check('memories_access_count_check', sql`${t.accessCount} >= 0`),
    // DA-07-11: value set from MemoryRow in
    // src/services/db/memories-get.ts and memories-list.ts
    // ('ready' | 'pending' | 'failed').
    check(
      'memories_indexing_status_check',
      sql`${t.indexingStatus} IN ('ready', 'pending', 'failed')`,
    ),
    index('memories_workspace_category_idx').on(t.workspaceId, t.category),
    index('memories_workspace_access_idx').on(t.workspaceId, t.accessCount),
    index('memories_workspace_scope_idx').on(t.workspaceId, t.scopeType, t.scopeId, t.status),
    index('memories_workspace_conflict_idx').on(t.workspaceId, t.conflictKey),
    index('memories_workspace_updated_idx').on(t.workspaceId, desc(t.updatedAt)),
    // DA-07-06: memories-list filters workspace_id + status (+ optional
    // category) and orders by (updated_at DESC, id DESC); the scope
    // index needs scope_type/scope_id first and the updated index
    // carries no status filter.
    index('memories_workspace_status_updated_idx').on(t.workspaceId, t.status, desc(t.updatedAt), desc(t.id)),
  ],
);

export const memoryJobs = pgTable(
  'memory_jobs',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    conversationId: bigint('conversation_id', { mode: 'number' })
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    status: text('status').notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('memory_jobs_workspace_conversation_revision_key').on(
      t.workspaceId,
      t.conversationId,
      t.revision,
    ),
    index('memory_jobs_workspace_status_idx').on(t.workspaceId, t.status, t.updatedAt),
    // DA-07-11: revision and attempt_count are counters, never
    // negative. No CHECK on status: no service code writes memory_jobs
    // yet, so no value set exists in code to mirror; the status set is
    // defined when the memory job worker lands.
    check('memory_jobs_revision_check', sql`${t.revision} >= 0`),
    check('memory_jobs_attempt_count_check', sql`${t.attemptCount} >= 0`),
  ],
);

export const memoryPolicies = pgTable(
  'memory_policies',
  {
    // One row per user. Replaces the upstream singleton row with id 1.
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    useMemories: boolean('use_memories').notNull().default(true),
    generateMemories: boolean('generate_memories').notNull().default(true),
    excludeExternalContext: boolean('exclude_external_context').notNull().default(true),
    generationStartedAt: timestamp('generation_started_at', { withTimezone: true, mode: 'date' }),
    defaultsVersion: integer('defaults_version').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    // DA-07-11: a defaults version counter, never negative.
    check('memory_policies_defaults_version_check', sql`${t.defaultsVersion} >= 0`),
  ],
);
