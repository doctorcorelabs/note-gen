// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Wave M11: Plugin host and installation tables (Fase 3, E1, AD-1207;
// desain E1 seksi 2.2). Three new tables, purely additive:
//
// - plugin_installs: one row per installed plugin per user. Holds the
//   validated manifest, the entry source text, locale and usage
//   payloads, and the previous version plus pending activation needed
//   for rollback and confirm-activation. Since AD-1213 it also holds
//   the previous full package snapshot (previous_package) that a
//   post-confirm rollback restores. Unique (user_id, plugin_id).
// - plugin_host_state: one row per (user, workspace) pair. Holds the
//   per-row optimistic-concurrency revision and the per-workspace
//   slice of host state (a map of plugin id to PluginWorkspaceState,
//   never the full client V1 document). The revision here is the
//   server counter; the client document revision stays a local
//   counter (desain E1 seksi 2.6 butir ii).
// - plugin_control: one row, id 1. Holds the server phase gate
//   ('off', 'p1', 'p2', or 'p3' since E4) and the runtime kill switch. The migration
//   default for phase stays 'off'; the flip to 'p2' happens only on
//   the E3 branch for staging tests, never through the migration
//   default (AD-1207 butir 1c, desain E1 seksi 4.2.6).
// - plugin_storage (E3, AD-1217; desain E3 seksi 2.2): one row per
//   stored key per (user, plugin, scope, workspace). Holds the JSON
//   value and a per-key revision that rises by 1 on every PUT. The
//   unique key is (user_id, plugin_id, scope, workspace_id, key);
//   there is deliberately no foreign key to plugin_installs, so
//   rows survive an uninstall with removeData false (desain E3
//   seksi 2.8) and are deleted explicitly when removeData is true.
//
// No credential column exists anywhere in this schema. No table
// here executes anything: there is no terminal or shell equivalent
// (AD-14), and no E1 route executes a command.

import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './m1-foundation.js';

// One stored full-package snapshot: the same six fields as a
// staged pending activation plus the install source, so a
// confirmed package can be restored whole by a post-confirm
// rollback (AD-1213). The pending_activation column keeps its
// Record<string, unknown> shape; the one shared validator in
// plugins-import.ts parses both columns into this shape.
export interface PluginPackageSnapshot {
  version: string;
  contentHash: string;
  source: string | null;
  manifest: Record<string, unknown>;
  entrySource: string | null;
  locale: Record<string, unknown> | null;
  usage: string | null;
}

export const pluginInstalls = pgTable(
  'plugin_installs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    pluginId: text('plugin_id').notNull(),
    version: text('version').notNull(),
    contentHash: text('content_hash').notNull(),
    source: text('source').notNull(),
    // The validated manifest as received, never edited by the server.
    manifest: jsonb('manifest').$type<Record<string, unknown>>().notNull(),
    // Plugin entry JS source text, at most 5 MiB per entry (worker
    // entry limit, desain E1 seksi 5 butir 3). Read only through the
    // package endpoint (E2/E3), never through the installed list.
    entrySource: text('entry_source'),
    locale: jsonb('locale').$type<Record<string, unknown>>(),
    usage: text('usage'),
    // Map of normalized resource path to base64 content, filled by
    // the E3 import from manifest.resources (desain E3 seksi 3.4);
    // null for rows installed before migration 0013, which have no
    // stored resources until re-imported.
    resources: jsonb('resources').$type<Record<string, string>>(),
    // Previous version kept for rollback after a failed activation.
    previousVersion: text('previous_version'),
    // Pending update awaiting confirm-activation after a successful
    // activation; null when no update is pending.
    pendingActivation: jsonb('pending_activation').$type<Record<string, unknown>>(),
    // Snapshot of the package replaced by the last
    // confirm-activation, null when no confirmed package has been
    // replaced yet. Restored whole by a post-confirm rollback and
    // consumed by it (AD-1213); never returned by any API.
    previousPackage: jsonb('previous_package').$type<PluginPackageSnapshot>(),
    installedAt: timestamp('installed_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('plugin_installs_user_plugin_key').on(t.userId, t.pluginId),
    check('plugin_installs_source_check', sql`${t.source} IN ('marketplace', 'local', 'development')`),
  ],
);

export const pluginHostState = pgTable(
  'plugin_host_state',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // The client currentWorkspaceId, sent as the workspaceId query
    // (desain E1 seksi 2.6 butir i). An opaque id, never a path.
    workspaceId: text('workspace_id').notNull(),
    // Per-row revision, raised by 1 on every successful PUT for
    // this (user, workspace) pair. Never negative.
    revision: bigint('revision', { mode: 'number' }).notNull().default(0),
    // Per-workspace slice: map of plugin id to PluginWorkspaceState
    // for this workspace only. schemaVersion travels inside the
    // jsonb and must be 1 (desain E1 seksi 2.6 butir iii).
    state: jsonb('state').$type<Record<string, unknown>>().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.workspaceId] }),
    check('plugin_host_state_revision_check', sql`${t.revision} >= 0`),
  ],
);

export const pluginStorage = pgTable(
  'plugin_storage',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Plugin id from the path, verbatim. No foreign key to
    // plugin_installs (see the header comment).
    pluginId: text('plugin_id').notNull(),
    // 'device' or 'workspace'. A device row has workspace_id '';
    // a workspace row has the server workspace UUID from the
    // session identity, never the opaque client id.
    scope: text('scope').notNull(),
    workspaceId: text('workspace_id').notNull().default(''),
    // Raw user key (not the broker composite key); validated
    // against the broker pattern by the route.
    key: text('key').notNull(),
    // Any JSON value, including null. Never written to audit.
    value: jsonb('value').$type<unknown>().notNull(),
    // 1 on creation, plus 1 on every successful PUT. Informative
    // in E3; no expectedRevision guard is enforced.
    revision: bigint('revision', { mode: 'number' }).notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    unique('plugin_storage_user_plugin_scope_ws_key').on(
      t.userId,
      t.pluginId,
      t.scope,
      t.workspaceId,
      t.key,
    ),
    check('plugin_storage_scope_check', sql`${t.scope} IN ('device', 'workspace')`),
    check(
      'plugin_storage_workspace_check',
      sql`(${t.scope} = 'device' AND ${t.workspaceId} = '') OR (${t.scope} = 'workspace' AND ${t.workspaceId} <> '')`,
    ),
    check('plugin_storage_revision_check', sql`${t.revision} >= 1`),
    index('plugin_storage_user_plugin_idx').on(t.userId, t.pluginId),
  ],
);

export const pluginControl = pgTable(
  'plugin_control',
  {
    // Exactly one row, id 1. The check below enforces that.
    id: integer('id').primaryKey(),
    // Server phase gate. 'off', 'p1', 'p2', and 'p3' exist since E4
    // (migration 0014 widens the check); 'p3' opens the network
    // proxy route (desain E4 seksi 4.3).
    phase: text('phase').notNull().default('off'),
    killSwitchActive: boolean('kill_switch_active').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // Admin who last flipped the switch; SET NULL so the control row
    // survives account removal.
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    check('plugin_control_id_check', sql`${t.id} = 1`),
    check('plugin_control_phase_check', sql`${t.phase} IN ('off', 'p1', 'p2', 'p3')`),
  ],
);
