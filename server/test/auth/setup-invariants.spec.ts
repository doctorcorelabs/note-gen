// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// DA-07-08: owner/member invariant regression pins. The database cannot
// enforce the invariant (no trigger per V1-03 section 1.3, no CHECK can
// express it across two tables), so it is guarded by a single write
// path plus this test:
//
// - The only production inserts into users, workspaces, and
//   workspace_members are inside DrizzleAuthStore.createFirstAccount
//   (server/src/auth/store.ts), which inserts the user, the workspace,
//   and the owner member row in one transaction under an advisory lock.
// - After setup, the three invariant states hold: (a) the workspace
//   owner has a member row; (b) no member row carries role 'owner' for
//   a user who is not the workspace owner; (c) the workspace has an
//   owner member row.
//
// LAYER: the behavioral half runs against FakeAuthStore, which mirrors
// the DrizzleAuthStore setup semantics; it does NOT prove the Drizzle
// SQL. A database-backed run of the same invariants against
// DrizzleAuthStore stays open debt for a run with Postgres, like the
// other DB-backed specs that skip without HANDLERS_A_DATABASE_URL.

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FakeAuthStore } from './fake-store.js';

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const STORE_PATH = join(SERVER_ROOT, 'auth', 'store.ts');

function methodBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThanOrEqual(0);
  // The function-body brace is the first '{' at paren depth 0 and
  // angle depth 0 after the signature; the parameter list opens with
  // an object literal and the return type is a Promise<{...}>.
  let parens = 0;
  let angles = 0;
  let open = -1;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') parens += 1;
    if (ch === ')') parens -= 1;
    if (ch === '<') angles += 1;
    if (ch === '>') angles -= 1;
    if (ch === '{' && parens === 0 && angles === 0) {
      open = i;
      break;
    }
  }
  expect(open).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced braces after ${signature}`);
}

describe('DA-07-08 setup owner/member invariants', () => {
  it('only createFirstAccount inserts users, workspaces, and workspace_members', async () => {
    const source = await readFile(STORE_PATH, 'utf-8');
    const body = methodBody(source, 'async createFirstAccount(');
    expect(body).toContain('.insert(users)');
    expect(body).toContain('.insert(workspaces)');
    expect(body).toContain('.insert(workspaceMembers)');
    expect(body).toMatch(/insert\(workspaceMembers\)\.values\(\{\s*workspaceId,\s*userId,\s*role:\s*'owner'\s*\}\)/);
    const rest = source.replace(body, '');
    expect(rest).not.toContain('.insert(users)');
    expect(rest).not.toContain('.insert(workspaces)');
    expect(rest).not.toContain('.insert(workspaceMembers)');
  });

  it('setup leaves exactly one owner member row matching the workspace owner', async () => {
    const store = new FakeAuthStore();
    const now = new Date('2026-12-02T00:00:00.000Z');
    const { userId, workspaceId } = await store.createFirstAccount({
      email: 'owner@example.invalid',
      passwordHash: 'hash-fixture',
      workspaceName: 'Workspace',
      now,
      ip: null,
      userAgent: null,
    });
    const workspace = store.workspaces.find((row) => row.id === workspaceId);
    expect(workspace).toBeDefined();
    expect(workspace?.ownerUserId).toBe(userId);
    const members = store.members.filter((row) => row.workspaceId === workspaceId);
    // (a) the owner has a member row; (c) the workspace has an owner row.
    expect(members).toHaveLength(1);
    expect(members[0]?.userId).toBe(userId);
    expect(members[0]?.role).toBe('owner');
    // (b) no owner-role row for a user who is not the workspace owner.
    const strayOwners = store.members.filter(
      (row) => row.role === 'owner' && row.userId !== workspace?.ownerUserId,
    );
    expect(strayOwners).toHaveLength(0);
  });
});
