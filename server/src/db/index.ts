// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Database accessor for the API server. This path is binding: endpoint
// workers import getDb (and the table definitions) from here.
//
//   import { getDb, marks } from '../db/index.js';
//   const db = getDb();
//   await db.select().from(marks).where(eq(marks.workspaceId, workspaceId));
//
// Rules:
// - The driver is node-postgres (pg) through Drizzle ORM, on the
//   shared pool in ./pool.ts: the same Pool the health checks use.
//   Before 1 Des 2026 the driver was postgres.js (AD-05) with a
//   separate client; that driver died on an uncaught TypeError inside
//   its own connection handling when the database closed a
//   connection abruptly (Uji B finding 1), and the process died with
//   it. The pg Pool carries an error handler, so a sudden database
//   loss only rejects the in-flight query. No postgres.js client
//   remains in the server. Pool options (max, connection timeout)
//   come from the first acquirer of a URL; see pool.ts.
// - Importing this module never connects and never throws: the pool
//   is created lazily on the first getDb() call, and pg connects
//   lazily on first use. getDb() throws only when no DATABASE_URL is
//   available; the error names the variable, never its value.
// - getDb() never runs migrations. Migrations run through
//   ./migrate.ts, called explicitly at server start by the startup wiring
//   (which honors MIGRATE_ON_START). Calling getDb() against a database
//   whose migrations are not current fails on first use, with a driver
//   error, exactly like any other unmigrated access.
// - Pool sizing uses the shared-pool defaults (max 10) until
//   measurements exist (V1-03 section 2.4). createDb accepts an
//   explicit max for tests and for callers that need an isolated
//   client; it is honored only when this handle creates the pool.
// - Transactions use one pooled connection for their duration via
//   db.transaction(). No caller may issue manual transaction statements.
//
// Driver value mapping (verified against drizzle-orm 0.44 before the
// switch, so the change is behavior-preserving): bigint columns with
// mode 'number' map through Number(), the count() helper maps
// through Number(), and numeric stays a string, exactly as the
// postgres.js driver returned. Raw sql<number> counts are already
// wrapped with Number() at their call sites.
//
// Id limits (DA-07-19, latent; no current impact):
// - Every bigint primary key is GENERATED ALWAYS AS IDENTITY, so an
//   insert with an explicit id is rejected unless it says
//   OVERRIDING SYSTEM VALUE. Any future import or replay that
//   restores ids must use that clause; the migration files
//   themselves never insert explicit ids.
// - Those bigint columns are mapped mode 'number', so a value above
//   2^53 loses precision when read. That is safe today (no id is
//   near that bound), but a read that needs full precision must use
//   mode 'bigint' for that column, which is a design decision, not
//   a silent change: it changes the TypeScript type of the id.
// - memories.id is text with no database default (see
//   schema/m7-memory.ts): the server is the only id generator for
//   it, and the memories.create handler is still a 410 stub, so
//   that contract is untested until the handler is built.

import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { acquireSharedPool, releaseSharedPool } from './pool.js';
import { schema } from './schema/index.js';

export * from './schema/index.js';
export { schema };

export type Database = NodePgDatabase<typeof schema>;

export interface DbHandle {
  db: Database;
  client: Pool;
  close: () => Promise<void>;
}

export interface CreateDbOptions {
  // Maximum pooled connections. When omitted, the shared-pool
  // default applies. Honored only when this handle creates the
  // pool for the URL; later callers share the existing pool.
  max?: number;
  // Seconds to wait for a new connection before failing. When omitted,
  // the shared-pool default applies. Background workers set a short
  // bound so an unreachable database fails fast instead of wedging
  // the worker loop (F2-2, wave G-F2-2b); the bound is honored only
  // when this handle creates the pool for the URL.
  connectTimeoutSeconds?: number;
  // Seconds close() waits for in-flight queries before resolving
  // anyway. When omitted, close waits for the pool to drain.
  closeTimeoutSeconds?: number;
}

export function createDb(databaseUrl: string, options: CreateDbOptions = {}): DbHandle {
  const pool = acquireSharedPool(databaseUrl, {
    ...(options.max !== undefined ? { max: options.max } : {}),
    ...(options.connectTimeoutSeconds !== undefined
      ? { connectionTimeoutMs: options.connectTimeoutSeconds * 1000 }
      : {}),
  });
  const db = drizzle(pool, { schema });
  let closed = false;
  return {
    db,
    client: pool,
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      await releaseSharedPool(
        databaseUrl,
        options.closeTimeoutSeconds !== undefined
          ? options.closeTimeoutSeconds * 1000
          : undefined,
      );
    },
  };
}

let singleton: DbHandle | null = null;

function readDatabaseUrl(explicit: string | undefined): string {
  const value = explicit !== undefined && explicit.trim() !== '' ? explicit.trim() : undefined;
  const fromEnv = process.env.DATABASE_URL;
  const resolved = value ?? (fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv.trim() : undefined);
  if (resolved === undefined) {
    throw new Error('DATABASE_URL is not set; the database accessor cannot be created.');
  }
  return resolved;
}

// Returns the process-wide database handle, creating it on first call.
// The first call wins: a later call with a different URL returns the
// existing handle. Tests and tools that need isolation must use
// createDb() instead of this singleton.
export function getDb(databaseUrl?: string): Database {
  if (singleton !== null) {
    return singleton.db;
  }
  singleton = createDb(readDatabaseUrl(databaseUrl));
  return singleton.db;
}

// Closes the singleton client, if one was created. Safe to call when no
// singleton exists. The db close adapter (registration/db-close.ts)
// appends this to the shared close registry, so server shutdown
// closes the runner first and the singleton second.
export async function closeDb(): Promise<void> {
  if (singleton !== null) {
    const handle = singleton;
    singleton = null;
    await handle.close();
  }
}

// True when a DATABASE_URL is available from the argument or the
// environment. Lets startup wiring decide whether database access is
// configured without creating the client.
export function isDbConfigured(databaseUrl?: string): boolean {
  if (databaseUrl !== undefined && databaseUrl.trim() !== '') {
    return true;
  }
  const fromEnv = process.env.DATABASE_URL;
  return fromEnv !== undefined && fromEnv.trim() !== '';
}
