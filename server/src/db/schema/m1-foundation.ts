// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Wave M1: foundation tables (auth, workspace, settings, secrets).
//
// Source: fase1/desain-sql-adapter.md section 1.2 (V1-03), wave M1,
// with the auth shape of fase1/desain-auth.md section 1 (V1-08)
// applied by the forward-only M8 migrations 0001-0004 (AD-25).
// Table and column names are snake_case in Postgres; the service layer
// maps them to camelCase JSON. Times are timestamptz in the database and
// epoch milliseconds in the API. Status values use text plus CHECK, never
// a Postgres enum type, so new values need no type migration.
//
// History: the 0000 migration holds the V1-03 M1 shape (login,
// api_tokens, owner_id, devices table). Migration 0001 added the V1-08
// columns and tables, migration 0002 tightened them after the data
// procedure ran, migration 0003 removed the old M1 columns, and
// migration 0004 removed the devices and api_tokens tables. This file
// is the final, post-M8 shape. The contract phase needed two journal
// entries because drizzle-kit emits DROP TABLE before DROP CONSTRAINT
// in a single generate, which fails on the sessions FK; see
// laporan-v3-01a-m8.md.

import { desc, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// Binary column type. drizzle-orm pg-core has no built-in bytea builder,
// so the type is declared explicitly. The postgres.js driver maps bytea
// to and from Buffer values.
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

// IP address column type. drizzle-orm pg-core has no built-in inet
// builder, so the type is declared explicitly, mirroring bytea above.
// The postgres.js driver maps inet to and from string values.
export const inet = customType<{ data: string; driverData: string }>({
  dataType: () => 'inet',
});

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // The only login identifier. Uniqueness is case-insensitive via
    // the lower() index below, without the citext extension (R1).
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    credentialEpoch: integer('credential_epoch').notNull().default(0),
    role: text('role').notNull().default('user'),
    status: text('status').notNull().default('active'),
    totpEnabled: boolean('totp_enabled').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true, mode: 'date' }),
    disabledAt: timestamp('disabled_at', { withTimezone: true, mode: 'date' }),
    disabledReason: text('disabled_reason'),
  },
  (t) => [
    uniqueIndex('users_email_unique_idx').using('btree', sql`lower(${t.email})`),
    index('users_status_idx').on(t.status),
    check('users_role_check', sql`${t.role} IN ('user', 'admin')`),
    check('users_status_check', sql`${t.status} IN ('active', 'disabled')`),
    // DA-07-11: email contract, mirroring the app rule in
    // src/auth/crypto.ts (normalizeEmail + isPlausibleEmail): the only
    // production write path is the setup route, which normalizes the
    // address before insert, so every stored value is already trimmed
    // and lowercase. The length bound matches isPlausibleEmail (3..254).
    check('users_email_format_check', sql`${t.email} ~ '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$'`),
    check('users_email_lower_check', sql`${t.email} = lower(${t.email})`),
    check('users_email_length_check', sql`char_length(${t.email}) BETWEEN 3 AND 254`),
    check('users_credential_epoch_check', sql`${t.credentialEpoch} >= 0`),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // SHA-256 of the raw opaque session id. The raw value is never stored.
    sessionHash: text('session_hash').notNull(),
    // SHA-256 of the raw CSRF token for this session.
    csrfTokenHash: text('csrf_token_hash').notNull(),
    // Copy of users.credential_epoch at session creation time.
    credentialEpoch: integer('credential_epoch').notNull().default(0),
    deviceLabel: text('device_label').notNull(),
    // Raw User-Agent, truncated to 512 characters by the service layer.
    userAgent: text('user_agent'),
    createdIp: inet('created_ip'),
    lastSeenIp: inet('last_seen_ip'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    // created_at + 30 days, never extended. Idle expiry is computed in
    // code from last_seen_at + 24 hours, not from a column.
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    stepUpAt: timestamp('step_up_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('sessions_session_hash_key').on(t.sessionHash),
    index('sessions_user_created_idx').on(t.userId, t.createdAt),
    index('sessions_absolute_expires_idx').on(t.absoluteExpiresAt),
    // DA-07-11: copy of users.credential_epoch, same non-negative class.
    check('sessions_credential_epoch_check', sql`${t.credentialEpoch} >= 0`),
    // DA-07-06: listSessionsByUser orders by last_seen_at DESC over a
    // user_id filter; the (user_id, created_at) index cannot serve it.
    index('sessions_user_last_seen_idx').on(t.userId, desc(t.lastSeenAt)),
  ],
);

// DA-07-08: owner/member invariant. The database cannot enforce it:
// (a) every workspace's owner_user_id must have a workspace_members
// row; (b) no member row may carry role 'owner' for a user who is not
// the workspace's owner_user_id; (c) every workspace must have an
// owner member row. The single production write path is the setup
// transaction in server/src/auth/store.ts (createFirstAccount), which
// inserts the user, the workspace, and the owner member row in one
// transaction, and the regression test in
// server/test/auth/setup-invariants.spec.ts pins both the single
// write path and the three invariants. Do not add a trigger: V1-03
// section 1.3 moves trigger behavior to the service layer.
export const workspaces = pgTable(
  'workspaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    storageQuotaBytes: bigint('storage_quota_bytes', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index('workspaces_owner_user_id_idx').on(t.ownerUserId),
    // DA-07-11: a quota is a byte count, never negative. The CHECK on
    // NULL passes, so it only constrains rows that carry a quota.
    check('workspaces_storage_quota_bytes_check', sql`${t.storageQuotaBytes} >= 0`),
  ],
);

export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    check('workspace_members_role_check', sql`${t.role} IN ('owner', 'editor', 'viewer')`),
    index('workspace_members_user_id_idx').on(t.userId),
  ],
);

export const settings = pgTable(
  'settings',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    value: jsonb('value').$type<unknown>().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

export const settingRevisions = pgTable(
  'setting_revisions',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    revision: bigint('revision', { mode: 'number' }).notNull().default(0),
  },
  (t) => [
    // DA-07-11: a revision counter, never negative.
    check('setting_revisions_revision_check', sql`${t.revision} >= 0`),
  ],
);

export const secrets = pgTable(
  'secrets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    ref: text('ref').notNull(),
    // AES-256-GCM ciphertext plus nonce. No plaintext column exists.
    ciphertext: bytea('ciphertext').notNull(),
    nonce: bytea('nonce').notNull(),
    keyVersion: integer('key_version').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('secrets_user_kind_ref_key').on(t.userId, t.kind, t.ref),
    // DA-07-11: 'ai_provider' is the only kind in use anywhere in the
    // codebase (SECRET_KIND_AI_PROVIDER, src/services/settings/crypto-seam.ts).
    // Adding a new kind requires amending this CHECK by migration.
    check('secrets_kind_check', sql`${t.kind} = 'ai_provider'`),
    // DA-07-11: key versions come from readUInt32BE (lib/crypto/envelope.ts),
    // so they are unsigned; a negative version can never be produced.
    check('secrets_key_version_check', sql`${t.keyVersion} >= 0`),
  ],
);

export const auditEvents = pgTable(
  'audit_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    // Subject of the event. Null for events without an identified
    // account (for example a failed login for an unknown email; the
    // email is never recorded, in metadata or elsewhere).
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    // Account that performed the action; differs from the subject for
    // admin actions.
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    // From the catalog in desain-auth 12.1, enforced by code and by
    // NOT NULL (DA-07-04). No CHECK constraint yet: the catalog still
    // grows (fase 3a events were added after the catalog was written),
    // so the CHECK waits until the catalog is frozen.
    eventType: text('event_type').notNull(),
    ip: inet('ip'),
    userAgent: text('user_agent'),
    // Non-secret detail only. Must never hold passwords, tokens,
    // secrets, or credential hashes.
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    index('audit_events_user_created_idx').on(t.userId, t.createdAt),
    index('audit_events_event_created_idx').on(t.eventType, t.createdAt),
    index('audit_events_created_idx').on(t.createdAt),
    // DA-07-01: the only audit read filters by actor_user_id; none of
    // the indexes above starts with it. The old M1 form had
    // audit_events_actor_created_idx on (actor_id, created_at DESC);
    // it was dropped with the actor_id column in 0003 without a
    // replacement over actor_user_id.
    index('audit_events_actor_created_idx').on(t.actorUserId, desc(t.createdAt)),
  ],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    // Hash of the request body. Required by V1-03 section 4.3 rule 6:
    // a reused key with a different body must be answered 409, which is
    // impossible to decide without storing the body hash. This column is
    // an addition to the V1-03 table row, which lists the contract but no
    // column for the hash. See laporan-db-schema.md.
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').$type<unknown>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (t) => [
    uniqueIndex('idempotency_keys_user_scope_key').on(t.userId, t.scope, t.key),
    // DA-07-11: written from a real HTTP response status
    // (services/workspace/write-idempotency.ts, settings-service.ts seed 200).
    check('idempotency_keys_response_status_check', sql`${t.responseStatus} BETWEEN 100 AND 599`),
    // DA-07-03 (G08): the retention sweep deletes by expires_at; no
    // index served a global sweep over that column.
    index('idempotency_keys_expires_idx').on(t.expiresAt),
  ],
);
