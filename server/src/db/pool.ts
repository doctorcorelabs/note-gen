// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// The single Postgres connection pool for the API server.
//
// One pg Pool per DATABASE_URL, shared by the health checks and by
// the Drizzle data path (db/index.ts). The pool is created at startup
// from DATABASE_URL without an eager connection: when the database is
// down at startup, the server still starts, liveness still answers,
// and readiness reports the database check as failed. Health checks
// use this same pool, never a separate DSN or pool, so readiness
// tests exactly the configuration the application itself uses.
//
// Unification note (Uji B finding 1, 1 Des 2026): before this
// change the data path used a separate postgres.js client, which
// died on an uncaught TypeError inside the driver when Neon closed
// a connection abruptly, while the health pool (node-postgres) was
// immune. The data path now runs on this same pg Pool, so a sudden
// database loss only rejects the in-flight query; the process stays
// alive. No postgres.js client remains in the server.
//
// Sharing rules: acquireSharedPool returns the existing Pool for a
// URL and bumps its reference count; releaseSharedPool drops one
// reference and ends the Pool only when the count reaches zero, so
// handles created by different callers never close a pool another
// caller still uses. Pool options come from the FIRST acquirer of a
// URL and are ignored by later acquirers; the startup order
// (migrations, then health pool, then auth and routes) means the
// first acquirer always uses the defaults below, so the effective
// options are stable in production. The connection timeout default
// (30 seconds) is deliberately LONGER than any health-check timeout,
// so the check's own timeout always wins the race and the failure
// label stays DB_TIMEOUT instead of a driver timeout code. The
// statement timeout default (30 seconds, DA-28-17) follows the
// same rule: it bounds runaway queries without ever winning
// against a health check's own timeout.
//
// Idle client errors must never crash the process: pool.on('error')
// is attached at creation and stays silent (driver messages can
// carry host or credential fragments). The next health check
// surfaces the failure with a machine error code instead.
//
// The narrow HealthDbPool interface exists so health checks can be tested
// with fake pools. It exposes only what the checks need.

import { Pool } from 'pg';

export interface HealthDbClient {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  release: (err?: Error) => void;
}

export interface HealthDbPool {
  connect: () => Promise<HealthDbClient>;
  end: () => Promise<void>;
}

export interface SharedPoolOptions {
  // Maximum pooled connections. Honored only by the first acquirer
  // of a URL; later acquirers share the existing pool as-is.
  max?: number;
  // Milliseconds to wait for a pooled connection. Honored only by
  // the first acquirer of a URL.
  connectionTimeoutMs?: number;
  // Milliseconds a single statement may run before Postgres
  // cancels it (error 57014). Honored only by the first acquirer
  // of a URL. DA-28-17: the unified pool had no explicit statement
  // timeout, so a runaway query could hold a pooled connection
  // forever; the timeout bounds it.
  statementTimeoutMs?: number;
}

// Defaults for a newly created shared pool. Max 10 matches the
// postgres.js default the data path used before the switch; the
// health pool used max 5 when it was separate, and now shares the
// same 10 with the application.
const DEFAULT_SHARED_POOL_MAX = 10;
const DEFAULT_SHARED_POOL_CONNECTION_TIMEOUT_MS = 30000;
// DA-28-17: 30 s, the same as the connection timeout and
// deliberately LONGER than any health-check timeout, so a check's
// own timeout always wins the race and the failure label stays
// DB_TIMEOUT instead of a driver timeout code. A statement that
// runs longer than this is by definition runaway for this app:
// health checks run SELECT 1 and the data path runs interactive
// CRUD, both far below 30 s.
const DEFAULT_SHARED_POOL_STATEMENT_TIMEOUT_MS = 30000;
const SHARED_POOL_IDLE_TIMEOUT_MS = 30000;
const SHARED_POOL_MAX_LIFETIME_SECONDS = 600;

interface SharedPoolEntry {
  pool: Pool;
  refs: number;
}

const sharedPools = new Map<string, SharedPoolEntry>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Returns the shared pg Pool for a URL, creating it on first use.
// The Pool is never connected eagerly. Callers that need to stop
// using the pool must call releaseSharedPool exactly once per
// acquire; the pool ends only when the last reference is released.
export function acquireSharedPool(databaseUrl: string, options: SharedPoolOptions = {}): Pool {
  const existing = sharedPools.get(databaseUrl);
  if (existing !== undefined) {
    existing.refs += 1;
    return existing.pool;
  }
  const pool = new Pool({
    connectionString: databaseUrl,
    max: options.max ?? DEFAULT_SHARED_POOL_MAX,
    connectionTimeoutMillis:
      options.connectionTimeoutMs ?? DEFAULT_SHARED_POOL_CONNECTION_TIMEOUT_MS,
    // DA-28-17: pg passes statement_timeout to every new client
    // (SET statement_timeout), so the bound applies to the health
    // checks and the Drizzle data path alike, both of which share
    // this pool.
    statement_timeout: options.statementTimeoutMs ?? DEFAULT_SHARED_POOL_STATEMENT_TIMEOUT_MS,
    idleTimeoutMillis: SHARED_POOL_IDLE_TIMEOUT_MS,
    maxLifetimeSeconds: SHARED_POOL_MAX_LIFETIME_SECONDS,
  });
  // Idle client errors must never log raw driver messages (they can carry
  // host or credential fragments). The next health check surfaces the
  // failure with a machine error code instead.
  pool.on('error', () => {
    // Intentionally silent. See the comment above.
  });
  sharedPools.set(databaseUrl, { pool, refs: 1 });
  return pool;
}

// Releases one reference to the shared Pool for a URL. When the
// last reference is released the Pool ends. endTimeoutMs bounds how
// long the end waits for in-flight queries; on timeout the release
// still resolves and the pool keeps draining in the background (its
// end errors are swallowed so a late rejection can never become an
// unhandled rejection). Safe to call when no pool exists for the URL.
export async function releaseSharedPool(databaseUrl: string, endTimeoutMs?: number): Promise<void> {
  const entry = sharedPools.get(databaseUrl);
  if (entry === undefined) {
    return;
  }
  entry.refs -= 1;
  if (entry.refs > 0) {
    return;
  }
  sharedPools.delete(databaseUrl);
  const ending = entry.pool.end();
  // Swallow late end errors: the caller already resolved, and an
  // unhandled rejection here would trip the process safety net.
  ending.catch(() => {
    // Best effort: the pool is already gone from the registry.
  });
  if (endTimeoutMs !== undefined) {
    await Promise.race([ending, sleep(endTimeoutMs)]);
  } else {
    await ending;
  }
}

export function createPool(
  databaseUrl: string | undefined,
  connectionTimeoutMs: number,
): HealthDbPool | null {
  if (databaseUrl === undefined) {
    return null;
  }
  const pool = acquireSharedPool(databaseUrl, { connectionTimeoutMs });
  return {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: async (text, params) => {
          const result = await client.query(text, params);
          return { rows: result.rows as Array<Record<string, unknown>> };
        },
        release: (err) => {
          client.release(err);
        },
      };
    },
    end: async () => {
      await releaseSharedPool(databaseUrl);
    },
  };
}

export async function closePool(pool: HealthDbPool | null): Promise<void> {
  if (pool !== null) {
    await pool.end();
  }
}
