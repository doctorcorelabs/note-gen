// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// G08: purge functions for expired rows.
//
// The sweep host and interval are NOT decided here. DA-07-03 says
// the vehicle must be decided (a protected maintenance endpoint
// called by the host cron, or a Fase 2 worker); UTANG-AUTH2B-5 says
// "interval diputus parent". This module is the vehicle-agnostic
// core: pure per-table delete functions, batch-limited and counting,
// so any host (endpoint, worker, one-off script) can drive it
// without re-implementing the SQL. No host is wired here.
//
// Retentions, decided values only, from desain-auth:
// - account_action_tokens: purged 30 days after expiry (grace
//   period, desain-auth line 1022). The cutoff is now minus the
//   grace, applied to expires_at.
// - idempotency_keys: no explicit retention value exists in the
//   sources; the purge removes rows whose expires_at has passed,
//   which is the table's own expiry semantics. A grace period, if
//   wanted, is a parent decision.
// - audit_events: retention 90 days, decided by AD-1192 D-5(b),
//   ratifying the desain-auth 12.3 recommendation (which awaited
//   runbook ratification). The cutoff is now minus 90 days,
//   applied to created_at; the existing index on (created_at)
//   serves the pruning scan.
// - file_events, image_analysis_cache: retentions undecided in
//   the sources; no purge function here.
//
// Each function deletes at most one batch (default 1000 rows) and
// reports how many rows it removed, so a host can loop until the
// count reaches zero. The select-then-delete shape keeps the batch
// bound in plain Drizzle: PostgreSQL DELETE takes no LIMIT.

import { inArray, lt } from 'drizzle-orm';
import {
  accountActionTokens,
  auditEvents,
  idempotencyKeys,
  type Database,
} from '../../db/index.js';

export type DbTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export const ACCOUNT_ACTION_TOKEN_GRACE_DAYS = 30;
export const AUDIT_EVENTS_RETENTION_DAYS = 90;

export const DEFAULT_PURGE_BATCH_LIMIT = 1000;

export interface PurgeOptions {
  now?: Date;
  batchLimit?: number;
}

export interface PurgeResult {
  table: string;
  deleted: number;
  cutoff: Date;
}

export function accountActionTokenCutoff(now: Date): Date {
  return new Date(
    now.getTime() - ACCOUNT_ACTION_TOKEN_GRACE_DAYS * 24 * 60 * 60 * 1000,
  );
}

export function auditEventsCutoff(now: Date): Date {
  return new Date(
    now.getTime() - AUDIT_EVENTS_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  );
}

export async function purgeExpiredIdempotencyKeys(
  tx: DbTransaction,
  options: PurgeOptions = {},
): Promise<PurgeResult> {
  const now = options.now ?? new Date();
  const batchLimit = options.batchLimit ?? DEFAULT_PURGE_BATCH_LIMIT;
  const cutoff = now;
  const rows = await tx
    .select({ id: idempotencyKeys.id })
    .from(idempotencyKeys)
    .where(lt(idempotencyKeys.expiresAt, cutoff))
    .orderBy(idempotencyKeys.expiresAt)
    .limit(batchLimit);
  if (rows.length === 0) {
    return { table: 'idempotency_keys', deleted: 0, cutoff };
  }
  const deleted = await tx
    .delete(idempotencyKeys)
    .where(inArray(idempotencyKeys.id, rows.map((row) => row.id)))
    .returning({ id: idempotencyKeys.id });
  return { table: 'idempotency_keys', deleted: deleted.length, cutoff };
}

export async function purgeExpiredAccountActionTokens(
  tx: DbTransaction,
  options: PurgeOptions = {},
): Promise<PurgeResult> {
  const now = options.now ?? new Date();
  const batchLimit = options.batchLimit ?? DEFAULT_PURGE_BATCH_LIMIT;
  const cutoff = accountActionTokenCutoff(now);
  const rows = await tx
    .select({ id: accountActionTokens.id })
    .from(accountActionTokens)
    .where(lt(accountActionTokens.expiresAt, cutoff))
    .orderBy(accountActionTokens.expiresAt)
    .limit(batchLimit);
  if (rows.length === 0) {
    return { table: 'account_action_tokens', deleted: 0, cutoff };
  }
  const deleted = await tx
    .delete(accountActionTokens)
    .where(inArray(accountActionTokens.id, rows.map((row) => row.id)))
    .returning({ id: accountActionTokens.id });
  return { table: 'account_action_tokens', deleted: deleted.length, cutoff };
}

// Audit events older than the 90-day retention (AD-1192, D-5(b)).
// Deletes by created_at only and reports the count, never the
// content. Proxy log rows (plugin_proxy_fetch,
// plugin_proxy_ssrf_rejected) live in this table, so this is the
// pruning rule for the proxy logs too.
export async function purgeExpiredAuditEvents(
  tx: DbTransaction,
  options: PurgeOptions = {},
): Promise<PurgeResult> {
  const now = options.now ?? new Date();
  const batchLimit = options.batchLimit ?? DEFAULT_PURGE_BATCH_LIMIT;
  const cutoff = auditEventsCutoff(now);
  const rows = await tx
    .select({ id: auditEvents.id })
    .from(auditEvents)
    .where(lt(auditEvents.createdAt, cutoff))
    .orderBy(auditEvents.createdAt)
    .limit(batchLimit);
  if (rows.length === 0) {
    return { table: 'audit_events', deleted: 0, cutoff };
  }
  const deleted = await tx
    .delete(auditEvents)
    .where(inArray(auditEvents.id, rows.map((row) => row.id)))
    .returning({ id: auditEvents.id });
  return { table: 'audit_events', deleted: deleted.length, cutoff };
}

export async function purgeAllExpired(
  tx: DbTransaction,
  options: PurgeOptions = {},
): Promise<PurgeResult[]> {
  const idempotency = await purgeExpiredIdempotencyKeys(tx, options);
  const tokens = await purgeExpiredAccountActionTokens(tx, options);
  const audit = await purgeExpiredAuditEvents(tx, options);
  return [idempotency, tokens, audit];
}
