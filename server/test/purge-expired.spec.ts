// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Tests for the G08 retention sweep (purge-expired.ts):
// per-table delete functions for expired idempotency_keys and
// account_action_tokens rows.
//
// The cutoff arithmetic runs always, without a database. The
// database tests run only when PURGE_WRITE_DATABASE_URL is set.
// They seed one user, insert expired and fresh rows, exercise the
// purge functions through db.transaction, and remove the seeded
// rows afterwards. The database must already carry migrations M1-M8
// (runMigrations applies them, including 0008, in beforeAll).
// Scratch setup (own database, never a shared one):
//   psql <admin> -c "DROP DATABASE IF EXISTS purge_expired_db;" -c "CREATE DATABASE purge_expired_db;"
//   PURGE_WRITE_DATABASE_URL=<redacted>
//
// Env var name: PURGE_WRITE_DATABASE_URL. It is the only gate for
// the live section; without it the live tests report as skipped.

import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  accountActionTokens,
  createDb,
  idempotencyKeys,
  users,
  type Database,
  type DbHandle,
} from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  ACCOUNT_ACTION_TOKEN_GRACE_DAYS,
  DEFAULT_PURGE_BATCH_LIMIT,
  accountActionTokenCutoff,
  purgeAllExpired,
  purgeExpiredAccountActionTokens,
  purgeExpiredIdempotencyKeys,
} from '../src/services/db/purge-expired.js';

describe('purge cutoff arithmetic (no database)', () => {
  it('applies the 30-day grace to account action tokens', () => {
    expect(ACCOUNT_ACTION_TOKEN_GRACE_DAYS).toBe(30);
    const now = new Date('2026-12-02T00:00:00.000Z');
    expect(accountActionTokenCutoff(now)).toEqual(new Date('2026-11-02T00:00:00.000Z'));
  });

  it('defaults to a 1000-row batch', () => {
    expect(DEFAULT_PURGE_BATCH_LIMIT).toBe(1000);
  });
});

const TEST_DATABASE_URL = process.env.PURGE_WRITE_DATABASE_URL;
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

async function ensureDatabaseExists(databaseUrl: string): Promise<void> {
  const parsed = new URL(databaseUrl);
  const dbName = parsed.pathname.replace(/^\//, '');
  if (!DB_NAME_PATTERN.test(dbName)) {
    throw new Error('Test database name must be a plain identifier.');
  }
  const maintenance = new URL(databaseUrl);
  maintenance.pathname = '/postgres';
  const admin = new Pool({ connectionString: maintenance.toString(), max: 1 });
  try {
    const found = await admin.query('select 1 as one from pg_database where datname = $1', [
      dbName,
    ]);
    if (found.rows.length === 0) {
      await admin.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await admin.end();
  }
}

describe.skipIf(TEST_DATABASE_URL === undefined)('purge-expired against Postgres', () => {
  let db: Database;
  let close: () => Promise<void>;
  let userId: string;

  beforeAll(async () => {
    const url = TEST_DATABASE_URL as string;
    await ensureDatabaseExists(url);
    await runMigrations({ databaseUrl: url });
    const handle = createDb(url, { max: 5 });
    db = handle.db;
    close = handle.close;
    const inserted = await db
      .insert(users)
      .values({ email: `purge-${Date.now()}@example.invalid`, passwordHash: 'test-only-not-a-secret' })
      .returning({ id: users.id });
    userId = inserted[0].id;
  }, 120_000);

  afterAll(async () => {
    await db.delete(users).where(eq(users.id, userId));
    await close();
  });

  async function seedIdempotencyKey(expiresAt: Date, key: string): Promise<void> {
    await db.insert(idempotencyKeys).values({
      userId,
      scope: 'purge-test',
      key,
      requestHash: 'test-hash',
      responseStatus: 200,
      responseBody: {},
      expiresAt,
    });
  }

  async function seedActionToken(expiresAt: Date, tokenHash: string): Promise<void> {
    await db.insert(accountActionTokens).values({
      userId,
      email: 'purge@example.invalid',
      // The table CHECK only allows reset_password / invitation;
      // 'purge-test' is rejected at insert (23514). The purge logic
      // filters by expires_at only, so the purpose value is irrelevant.
      purpose: 'reset_password',
      tokenHash,
      expiresAt,
    });
  }

  async function countIdempotencyKeys(): Promise<number> {
    const rows = await db.select({ id: idempotencyKeys.id }).from(idempotencyKeys);
    return rows.length;
  }

  async function countActionTokens(): Promise<number> {
    const rows = await db.select({ id: accountActionTokens.id }).from(accountActionTokens);
    return rows.length;
  }

  it('deletes only expired idempotency keys and honors the batch limit', async () => {
    const now = new Date();
    const past = new Date(now.getTime() - 60 * 60 * 1000);
    const future = new Date(now.getTime() + 60 * 60 * 1000);
    await seedIdempotencyKey(past, `expired-1-${randomUUID()}`);
    await seedIdempotencyKey(past, `expired-2-${randomUUID()}`);
    await seedIdempotencyKey(past, `expired-3-${randomUUID()}`);
    await seedIdempotencyKey(future, `fresh-${randomUUID()}`);

    const first = await db.transaction((tx) =>
      purgeExpiredIdempotencyKeys(tx, { now, batchLimit: 2 }),
    );
    expect(first.table).toBe('idempotency_keys');
    expect(first.deleted).toBe(2);
    expect(first.cutoff).toEqual(now);
    const second = await db.transaction((tx) => purgeExpiredIdempotencyKeys(tx, { now }));
    expect(second.deleted).toBe(1);
    const third = await db.transaction((tx) => purgeExpiredIdempotencyKeys(tx, { now }));
    expect(third.deleted).toBe(0);
    expect(await countIdempotencyKeys()).toBe(1);
  });

  it('purges account action tokens only after the 30-day grace', async () => {
    const now = new Date();
    const day = 24 * 60 * 60 * 1000;
    await seedActionToken(new Date(now.getTime() - 40 * day), `old-${randomUUID()}`);
    await seedActionToken(new Date(now.getTime() - 10 * day), `recent-${randomUUID()}`);
    await seedActionToken(new Date(now.getTime() + day), `fresh-${randomUUID()}`);

    const result = await db.transaction((tx) =>
      purgeExpiredAccountActionTokens(tx, { now }),
    );
    expect(result.table).toBe('account_action_tokens');
    expect(result.deleted).toBe(1);
    expect(result.cutoff).toEqual(accountActionTokenCutoff(now));
    expect(await countActionTokens()).toBe(2);
  });

  it('purgeAllExpired sweeps both tables in one call', async () => {
    const now = new Date();
    const past = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000);
    await seedIdempotencyKey(past, `all-1-${randomUUID()}`);
    await seedActionToken(past, `all-1-${randomUUID()}`);

    const results = await db.transaction((tx) => purgeAllExpired(tx, { now }));
    expect(results.map((row) => [row.table, row.deleted])).toEqual([
      ['idempotency_keys', 1],
      ['account_action_tokens', 1],
    ]);
  });
});
