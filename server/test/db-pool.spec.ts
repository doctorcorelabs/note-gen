// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Tests for the shared Postgres pool options (server/src/db/pool.ts).
// No live database is needed: Pool creation is lazy, so acquiring
// and releasing a pool for an unroutable URL never connects. Each
// test uses its own URL so the module-level pool registry never
// shares a pool between tests.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { acquireSharedPool, releaseSharedPool } from '../src/db/pool.js';

function fakeUrl(): string {
  return `postgresql://user:pass@localhost:1/${randomUUID().replaceAll('-', '')}`;
}

describe('shared pool options (DA-28-17)', () => {
  it('sets an explicit statement timeout of 30 s by default', async () => {
    const url = fakeUrl();
    const pool = acquireSharedPool(url);
    try {
      expect(pool.options.statement_timeout).toBe(30000);
      expect(pool.options.max).toBe(10);
      expect(pool.options.connectionTimeoutMillis).toBe(30000);
    } finally {
      await releaseSharedPool(url);
    }
  });

  it('honors a statementTimeoutMs override from the first acquirer', async () => {
    const url = fakeUrl();
    const pool = acquireSharedPool(url, { statementTimeoutMs: 5000 });
    try {
      expect(pool.options.statement_timeout).toBe(5000);
    } finally {
      await releaseSharedPool(url);
    }
  });

  it('shares one pool per URL and ignores later acquirers options', async () => {
    const url = fakeUrl();
    const first = acquireSharedPool(url, { statementTimeoutMs: 5000 });
    const second = acquireSharedPool(url, { statementTimeoutMs: 9000 });
    try {
      expect(second).toBe(first);
      expect(first.options.statement_timeout).toBe(5000);
    } finally {
      await releaseSharedPool(url);
      await releaseSharedPool(url);
    }
  });
});
