// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// HTTP contract tests for the workspace trash routes (V3-05 part 3):
// DELETE file/folder to trash, batch move to trash, list, restore,
// purge one, and empty all
// (kontrak 3.1, desain-workspace-api.md 2.8 and 5.2). The app is the
// combined per-route app (read + write + trash) with a temp parent
// workspace root and the test doubles (Fase 2, S-P0-13); the
// identity resolver is a stub keyed by principal (S-P0-14), so
// isolation tests can use two accounts, a null identity, and an
// unsafe segment. Production wiring passes the Drizzle identity
// resolver (workspace-structure adapter). This spec proves the
// routes behave end to end under the frozen auth hook and envelope.
// (kontrak 3.1, desain-workspace-api.md 2.8 and 5.2). The app is a
// standalone Fastify instance built from the same frozen plugin
// functions buildApp uses, with the trash routes registered
// directly and a stub identity resolver, following the move spec
// setupIdempotent precedent: production wiring passes the Drizzle
// identity resolver (workspace-structure adapter), so these tests
// cannot run against buildApp with the placeholder database URL,
// because every trash request would fail closed 503 against the
// dead database. The read routes are registered as well, so the

//
// File name note: the root .gitignore ignores "*.test.*", which
// would silently drop a file named workspace-trash.test.ts from
// git. This file uses the .spec.ts suffix instead, which Vitest
// also picks up by default (same convention as the other specs).

import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  defaultVerifyOrigin,
  readCsrfTokenHeader,
  registerAuthHooks,
  type SessionPrincipal,
  type VerifySessionFn,
} from '../src/middleware/auth-hook.js';
import { registerErrorHandling } from '../src/plugins/error-handler.js';
import { registerRequestId, requestIdFromHeaders } from '../src/plugins/request-id.js';
import { registerWorkspaceReadRoutes } from '../src/routes/workspace-read.js';
import { registerWorkspaceTrashRoutes } from '../src/routes/workspace-trash.js';
import { registerWorkspaceWriteRoutes } from '../src/routes/workspace-write.js';
import { createTestPorts, TEST_USER_ID, TEST_WORKSPACE_ID } from './helpers/workspace-test-ports.js';
import type { WorkspaceIdentityResolver } from '../src/services/workspace/write-ports.js';

const TEST_ORIGIN = 'https://app.example.invalid';
const TEST_PRINCIPAL: SessionPrincipal = {
  userId: 'test-user',
  role: 'user',
  sessionId: 'good-session',
};
// Second account (S-P0-14 isolation tests): same shared workspace
// root in this slice (S-P0-13 owns the per-workspace root), a
// different trash directory.
const TEST_PRINCIPAL_B: SessionPrincipal = {
  userId: 'test-user-b',
  role: 'user',
  sessionId: 'good-session-b',
};
// Principal with no workspace: the resolver returns null.
const TEST_PRINCIPAL_NOWS: SessionPrincipal = {
  userId: 'test-user-nows',
  role: 'user',
  sessionId: 'good-session-nows',
};
// Principal whose user id is not a safe path segment.
const TEST_PRINCIPAL_EVIL: SessionPrincipal = {
  userId: 'evil/user',
  role: 'user',
  sessionId: 'good-session-evil',
};

// Second account identity (S-P0-14 isolation tests): distinct UUIDs
// so A and B resolve to different per-identity directories under
// the parent root (S-P0-13 engine). The stub keeps the principal
// mapping of S-P0-14, but with UUID segments, because roots.ts
// requires UUID identity segments.
const TEST_USER_ID_B = '00000000-0000-4000-8000-000000000003';
const TEST_WORKSPACE_ID_B = '00000000-0000-4000-8000-000000000004';

const resolveIdentity: WorkspaceIdentityResolver = async (principal) => {
  if (principal.userId === 'test-user') {
    return { workspaceId: TEST_WORKSPACE_ID, userId: TEST_USER_ID, actorId: undefined };
  }
  if (principal.userId === 'test-user-b') {
    return { workspaceId: TEST_WORKSPACE_ID_B, userId: TEST_USER_ID_B, actorId: undefined };
  }
  if (principal.userId === 'evil/user') {
    return { workspaceId: TEST_WORKSPACE_ID, userId: principal.userId, actorId: undefined };
  }
  return null;
};

const verifySession: VerifySessionFn = async ({ sessionId }) => {
  if (sessionId === 'good-session') {
    return TEST_PRINCIPAL;
  }
  if (sessionId === 'good-session-b') {
    return TEST_PRINCIPAL_B;
  }
  if (sessionId === 'good-session-nows') {
    return TEST_PRINCIPAL_NOWS;
  }
  if (sessionId === 'good-session-evil') {
    return TEST_PRINCIPAL_EVIL;
  }
  return null;
};

const AUTH_HEADERS = {
  cookie: 'notegen_session=good-session',
  origin: TEST_ORIGIN,
  'x-csrf-token': 'good-csrf',
} as const;

const AUTH_HEADERS_B = {
  cookie: 'notegen_session=good-session-b',
  origin: TEST_ORIGIN,
  'x-csrf-token': 'good-csrf',
} as const;

const AUTH_HEADERS_NOWS = {
  cookie: 'notegen_session=good-session-nows',
  origin: TEST_ORIGIN,
  'x-csrf-token': 'good-csrf',
} as const;

const AUTH_HEADERS_EVIL = {
  cookie: 'notegen_session=good-session-evil',
  origin: TEST_ORIGIN,
  'x-csrf-token': 'good-csrf',
} as const;

const READ_HEADERS = {
  cookie: 'notegen_session=good-session',
} as const;

const READ_HEADERS_B = {
  cookie: 'notegen_session=good-session-b',
} as const;

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

interface Fixture {
  app: FastifyInstance;
  // Fase 2, S-P0-13 (AD-1112 D1/D2): root is the resolved
  // identity's directory, where tests seed files and verify
  // on-disk state; workspaceRoot is the parent root.
  root: string;
  workspaceRoot: string;
  parent: string;
  // Second account's per-identity directory (isolation tests seed
  // B's files here; B never sees A's directory).
  rootB: string;
}

let fixture: Fixture | undefined;

// Fase 2, S-P0-13 (AD-1112 D2): buildApp file routes now require
// a database-backed identity resolver, so this spec builds the
// combined per-route app (read + write + trash) with the test
// doubles and the fake resolver, the same pattern the write
// conformance specs use.
// resolver: the identity resolver to wire. Defaults to the stub
// above; null wires NO resolver, so every route answers 503
// (fail-closed), which the no-resolver test proves.
async function buildTrashTestApp(
  workspaceRoot: string,
  trashRoot: string | undefined,
  resolver: WorkspaceIdentityResolver | null = resolveIdentity,
): Promise<FastifyInstance> {
  const bundle = createTestPorts(workspaceRoot);
  const app = Fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: (request) => requestIdFromHeaders(request.headers),
  });
  registerRequestId(app);
  registerErrorHandling(app, { version: 'test' });
  registerAuthHooks(app, {
    verifySession,
    verifyCsrf: async (request) => readCsrfTokenHeader(request) === 'good-csrf',
    verifyOrigin: defaultVerifyOrigin,
    canonicalOrigin: TEST_ORIGIN,
  });
  await registerWorkspaceReadRoutes(app, {
    workspaceRoot,
    ...(resolver === null ? {} : { resolveIdentity: resolver }),
  });
  await registerWorkspaceWriteRoutes(app, {
    ports: bundle.ports,
    workspaceRoot,
    ...(resolver === null ? {} : { resolveIdentity: resolver }),
  });
  await registerWorkspaceTrashRoutes(app, {
    workspaceRoot,
    ...(trashRoot === undefined ? {} : { trashRoot }),
    ...(resolver === null ? {} : { resolveIdentity: resolver }),
  });
  await app.ready();
  return app;
}

async function setup(
  makeTrashRoot?: (parent: string, root: string) => Promise<string>,
  resolver: WorkspaceIdentityResolver | null = resolveIdentity,
): Promise<Fixture> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'notegen-trash-')));
  const workspaceRoot = join(parent, 'workspace');
  await mkdir(workspaceRoot, { recursive: true });
  const root = join(workspaceRoot, TEST_USER_ID, TEST_WORKSPACE_ID);
  await mkdir(root, { recursive: true });
  const trashRoot = makeTrashRoot === undefined ? undefined : await makeTrashRoot(parent, workspaceRoot);
  const app = await buildTrashTestApp(workspaceRoot, trashRoot, resolver);
  const rootB = join(workspaceRoot, TEST_USER_ID_B, TEST_WORKSPACE_ID_B);
  await mkdir(rootB, { recursive: true });
  fixture = { app, root, workspaceRoot, parent, rootB };
  return fixture;
}

beforeEach(() => {
  fixture = undefined;
});

afterEach(async () => {
  if (fixture !== undefined) {
    await fixture.app.close();
    await rm(fixture.parent, { recursive: true, force: true });
    fixture = undefined;
  }
});

async function seed(root: string, relPath: string, content: Buffer | string): Promise<void> {
  const absolute = join(root, relPath);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
}

async function exists(fsPath: string): Promise<boolean> {
  return (await lstat(fsPath).catch(() => null)) !== null;
}

async function trashRootOf(parent: string): Promise<string | null> {
  const names = await readdir(parent);
  const found = names.find((name) => name.startsWith('.notegen-trash-'));
  return found === undefined ? null : join(parent, found);
}

async function trashDirOf(
  parent: string,
  userId = TEST_USER_ID,
  workspaceId = TEST_WORKSPACE_ID,
): Promise<string | null> {
  const names = await readdir(parent);
  const found = names.find((name) => name.startsWith('.notegen-trash-'));
  return found === undefined ? null : join(parent, found, userId, workspaceId);
}

function dataOf(res: { json(): unknown }): Record<string, unknown> {
  return (res.json() as { data: Record<string, unknown> }).data;
}

function errorOf(res: { json(): unknown }): {
  code: string;
  details: Record<string, unknown>;
} {
  const body = res.json() as { error: { code: string; details: Record<string, unknown> } };
  return body.error;
}

async function trashPaths(
  app: FastifyInstance,
  paths: unknown[],
  headers: Record<string, string> = { ...AUTH_HEADERS },
): Promise<{ statusCode: number; data: Record<string, unknown> }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/workspace/trash',
    headers: { ...headers, ...JSON_HEADERS },
    payload: JSON.stringify({ paths }),
  });
  return { statusCode: res.statusCode, data: dataOf(res) };
}

async function listTrash(
  app: FastifyInstance,
  query = '',
  headers: Record<string, string> = { ...READ_HEADERS },
): Promise<Record<string, unknown>> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/workspace/trash${query}`,
    headers: { ...headers },
  });
  expect(res.statusCode).toBe(200);
  return dataOf(res);
}

describe('POST /api/workspace/trash', () => {
  it('trashes a file outside the visible tree', async () => {
    const { app, root, parent } = await setup();
    await seed(root, 'notes/one.md', '# hello');
    const { statusCode, data } = await trashPaths(app, ['notes/one.md']);
    expect(statusCode).toBe(200);
    expect(data['moved']).toEqual(['notes/one.md']);
    expect(data['notFound']).toEqual([]);
    expect(data['rejected']).toEqual([]);
    expect(await exists(join(root, 'notes/one.md'))).toBe(false);
    const trashDir = await trashDirOf(parent);
    expect(trashDir).not.toBeNull();
    expect((trashDir as string).startsWith(`${parent}/`)).toBe(true);
    expect((trashDir as string).startsWith(`${root}/`)).toBe(false);
    const listed = await listTrash(app);
    expect(listed['totalCount']).toBe(1);
    expect(listed['totalSize']).toBe(7);
    const entries = listed['entries'] as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.['originalPath']).toBe('notes/one.md');
    expect(entries[0]?.['name']).toBe('one.md');
    expect(entries[0]?.['kind']).toBe('file');
    expect(entries[0]?.['size']).toBe(7);
    expect(entries[0]?.['entryCount']).toBe(1);
    expect(entries[0]?.['revision']).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(typeof entries[0]?.['deletedAt']).toBe('string');
    expect(entries[0]?.['id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('trashes a folder as one entry with subtree stats', async () => {
    const { app, root } = await setup();
    await seed(root, 'dir/a.md', 'aa');
    await seed(root, 'dir/b.md', 'bbb');
    await seed(root, 'dir/sub/c.md', 'cccc');
    const { statusCode, data } = await trashPaths(app, ['dir']);
    expect(statusCode).toBe(200);
    expect(data['moved']).toEqual(['dir']);
    expect(await exists(join(root, 'dir'))).toBe(false);
    const listed = await listTrash(app);
    const entries = listed['entries'] as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.['kind']).toBe('folder');
    expect(entries[0]?.['entryCount']).toBe(5);
    expect(entries[0]?.['size']).toBe(9);
    expect(entries[0]?.['revision']).toBeNull();
  });

  it('reports per-item results without failing the batch', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    const { statusCode, data } = await trashPaths(app, ['a.md', 'missing.md', '../escape.md']);
    expect(statusCode).toBe(200);
    expect(data['moved']).toEqual(['a.md']);
    expect(data['notFound']).toEqual(['missing.md']);
    expect(data['rejected']).toEqual([{ path: '../escape.md', reason: 'path_escapes_workspace' }]);
  });

  it('reports an already-trashed path as moved without duplication', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const second = await trashPaths(app, ['a.md']);
    expect(second.data['moved']).toEqual(['a.md']);
    expect(second.data['notFound']).toEqual([]);
    const listed = await listTrash(app);
    expect(listed['totalCount']).toBe(1);
  });

  it('rejects traversal, absolute, backslash, and empty-segment paths', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    const { statusCode, data } = await trashPaths(app, [
      '../escape.md',
      '/abs.md',
      'a/../../b.md',
      'a\\b.md',
      'a//b.md',
      'a/./b.md',
      '',
    ]);
    expect(statusCode).toBe(200);
    expect(data['moved']).toEqual([]);
    expect(data['notFound']).toEqual([]);
    const rejected = data['rejected'] as Array<{ path: string; reason: string }>;
    expect(rejected).toHaveLength(7);
    expect(rejected.find((r) => r.path === '../escape.md')?.reason).toBe('path_escapes_workspace');
    expect(rejected.find((r) => r.path === '/abs.md')?.reason).toBe('path_escapes_workspace');
    expect(rejected.find((r) => r.path === 'a\\b.md')?.reason).toBe('invalid_path');
    expect(await exists(join(root, 'a.md'))).toBe(true);
    const listed = await listTrash(app);
    expect(listed['totalCount']).toBe(0);
  });

  it('rejects hidden paths and symlink paths', async () => {
    const { app, root } = await setup();
    await seed(root, '.secret.md', 's');
    await seed(root, 'real.md', 'r');
    await symlink(join(root, 'real.md'), join(root, 'link.md'));
    const { data } = await trashPaths(app, ['.secret.md', 'link.md']);
    expect(data['moved']).toEqual([]);
    expect(data['rejected']).toEqual([
      { path: '.secret.md', reason: 'hidden_path' },
      { path: 'link.md', reason: 'symlink_not_allowed' },
    ]);
    expect(await exists(join(root, '.secret.md'))).toBe(true);
    expect(await exists(join(root, 'real.md'))).toBe(true);
  });

  it('validates the batch body', async () => {
    const { app } = await setup();
    const empty = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ paths: [] }),
    });
    expect(empty.statusCode).toBe(400);
    expect(errorOf(empty).code).toBe('validation_failed');
    const over = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ paths: Array.from({ length: 101 }, (_, i) => `f${i}.md`) }),
    });
    expect(over.statusCode).toBe(400);
    expect(errorOf(over).code).toBe('validation_failed');
    const missing = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(missing.statusCode).toBe(400);
    expect(errorOf(missing).code).toBe('validation_failed');
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ paths: ['a.md'], workspaceId: 'x' }),
    });
    expect(unknown.statusCode).toBe(400);
    expect(errorOf(unknown).code).toBe('validation_failed');
    const malformed = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: '{bad json',
    });
    expect(malformed.statusCode).toBe(400);
    expect(errorOf(malformed).code).toBe('invalid_json');
  });

  it('requires a session, origin, and CSRF token', async () => {
    const { app } = await setup();
    const noSession = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { ...JSON_HEADERS },
      payload: JSON.stringify({ paths: ['a.md'] }),
    });
    expect(noSession.statusCode).toBe(401);
    expect(errorOf(noSession).code).toBe('unauthenticated');
    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { cookie: AUTH_HEADERS.cookie, origin: TEST_ORIGIN, ...JSON_HEADERS },
      payload: JSON.stringify({ paths: ['a.md'] }),
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(errorOf(noCsrf).code).toBe('csrf_invalid');
    const badOrigin = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, origin: 'https://evil.example.invalid', ...JSON_HEADERS },
      payload: JSON.stringify({ paths: ['a.md'] }),
    });
    expect(badOrigin.statusCode).toBe(403);
    expect(errorOf(badOrigin).code).toBe('origin_rejected');
  });
});

describe('GET /api/workspace/trash', () => {
  it('answers an empty trash without creating a trash directory', async () => {
    const { app, parent } = await setup();
    const listed = await listTrash(app);
    expect(listed['entries']).toEqual([]);
    expect(listed['nextCursor']).toBeNull();
    expect(listed['hasMore']).toBe(false);
    expect(listed['totalCount']).toBe(0);
    expect(listed['totalSize']).toBe(0);
    expect(await trashDirOf(parent)).toBeNull();
  });

  it('paginates with totals over all entries', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    await seed(root, 'b.md', 'bb');
    await seed(root, 'c.md', 'ccc');
    await trashPaths(app, ['a.md', 'b.md', 'c.md']);
    const first = await listTrash(app, '?limit=2');
    const firstEntries = first['entries'] as Array<Record<string, unknown>>;
    expect(firstEntries).toHaveLength(2);
    expect(first['hasMore']).toBe(true);
    expect(typeof first['nextCursor']).toBe('string');
    expect(first['totalCount']).toBe(3);
    expect(first['totalSize']).toBe(6);
    const second = await listTrash(app, `?limit=2&cursor=${first['nextCursor'] as string}`);
    const secondEntries = second['entries'] as Array<Record<string, unknown>>;
    expect(secondEntries).toHaveLength(1);
    expect(second['hasMore']).toBe(false);
    expect(second['nextCursor']).toBeNull();
    expect(second['totalCount']).toBe(3);
    const ids = [...firstEntries, ...secondEntries].map((e) => e['id']);
    expect(new Set(ids).size).toBe(3);
    const deletedAts = [...firstEntries, ...secondEntries].map((e) => e['deletedAt'] as string);
    for (let i = 1; i < deletedAts.length; i += 1) {
      expect(deletedAts[i] as string <= (deletedAts[i - 1] as string)).toBe(true);
    }
  });

  it('rejects bad cursors and limits, and clamps an over-max limit', async () => {
    const { app } = await setup();
    const badCursor = await app.inject({
      method: 'GET',
      url: '/api/workspace/trash?cursor=not-a-cursor!!',
      headers: { ...READ_HEADERS },
    });
    expect(badCursor.statusCode).toBe(400);
    expect(errorOf(badCursor).code).toBe('invalid_cursor');
    for (const limit of ['0', 'abc', '-1', '1.5']) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/workspace/trash?limit=${limit}`,
        headers: { ...READ_HEADERS },
      });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe('invalid_limit');
    }
    const clamped = await listTrash(app, '?limit=999');
    expect(clamped['totalCount']).toBe(0);
  });

  it('requires a session', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'GET', url: '/api/workspace/trash' });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
  });
});

describe('POST /api/workspace/trash/:id/restore', () => {
  it('restores a file to its original path with the same revision', async () => {
    const { app, root } = await setup();
    await seed(root, 'notes/one.md', '# hello');
    await trashPaths(app, ['notes/one.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const res = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(res.statusCode).toBe(200);
    const data = dataOf(res);
    expect(data['id']).toBe(entry['id']);
    expect(data['originalPath']).toBe('notes/one.md');
    expect(data['restoredPath']).toBe('notes/one.md');
    expect(data['kind']).toBe('file');
    expect(data['revision']).toBe(entry['revision']);
    expect(data['size']).toBe(7);
    expect(typeof data['restoredAt']).toBe('string');
    expect(await readFile(join(root, 'notes/one.md'), 'utf8')).toBe('# hello');
    expect((await listTrash(app))['totalCount']).toBe(0);
    const again = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(again.statusCode).toBe(404);
    expect(errorOf(again).code).toBe('not_found');
  });

  it('restores a folder subtree whole', async () => {
    const { app, root } = await setup();
    await seed(root, 'dir/a.md', 'aa');
    await seed(root, 'dir/sub/c.md', 'cccc');
    await trashPaths(app, ['dir']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const res = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(res.statusCode).toBe(200);
    expect(dataOf(res)['kind']).toBe('folder');
    expect(dataOf(res)['revision']).toBeNull();
    expect(await readFile(join(root, 'dir/a.md'), 'utf8')).toBe('aa');
    expect(await readFile(join(root, 'dir/sub/c.md'), 'utf8')).toBe('cccc');
  });

  it('restores to a target with a new revision and creates parents', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'hello');
    await trashPaths(app, ['a.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const res = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ target: 'new/deep/renamed.md' }),
    });
    expect(res.statusCode).toBe(200);
    const data = dataOf(res);
    expect(data['originalPath']).toBe('a.md');
    expect(data['restoredPath']).toBe('new/deep/renamed.md');
    expect(data['revision']).not.toBe(entry['revision']);
    expect(await readFile(join(root, 'new/deep/renamed.md'), 'utf8')).toBe('hello');
    expect(await exists(join(root, 'a.md'))).toBe(false);
  });

  it('never overwrites an occupied target and suggests a copy name', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'old');
    await trashPaths(app, ['a.md']);
    await seed(root, 'a.md', 'new');
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const res = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(res.statusCode).toBe(409);
    const error = errorOf(res);
    expect(error.code).toBe('target_exists');
    expect(error.details['suggestedTarget']).toBe('a (salinan).md');
    expect(error.details['existingKind']).toBe('file');
    expect(await readFile(join(root, 'a.md'), 'utf8')).toBe('new');
    expect((await listTrash(app))['totalCount']).toBe(1);
    const toSuggestion = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ target: 'a (salinan).md' }),
    });
    expect(toSuggestion.statusCode).toBe(200);
    expect(await readFile(join(root, 'a (salinan).md'), 'utf8')).toBe('old');
  });

  it('reports an occupied folder target with existingKind folder', async () => {
    const { app, root } = await setup();
    await seed(root, 'x.md', 'x');
    await trashPaths(app, ['x.md']);
    await mkdir(join(root, 'taken'), { recursive: true });
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const res = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ target: 'taken' }),
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('target_exists');
    expect(errorOf(res).details['existingKind']).toBe('folder');
  });

  it('rejects invalid targets and unknown body fields', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    for (const target of ['../escape.md', '/abs.md', '.hidden.md', '']) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/workspace/trash/${entry['id'] as string}/restore`,
        headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
        payload: JSON.stringify({ target }),
      });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe('invalid_path');
    }
    const wrongType = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ target: 42 }),
    });
    expect(wrongType.statusCode).toBe(400);
    expect(errorOf(wrongType).code).toBe('validation_failed');
    const unknown = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ target: 'b.md', force: true }),
    });
    expect(unknown.statusCode).toBe(400);
    expect(errorOf(unknown).code).toBe('validation_failed');
  });

  it('answers 404 for unknown and malformed ids', async () => {
    const { app } = await setup();
    for (const id of ['3f8a2c1e-0000-4000-8000-000000000001', 'not-a-uuid', '..']) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/workspace/trash/${id}/restore`,
        headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
        payload: JSON.stringify({}),
      });
      expect(res.statusCode).toBe(404);
      expect(errorOf(res).code).toBe('not_found');
    }
  });

  it('answers 500 trash_blob_missing when the blob is gone, keeping the entry', async () => {
    const { app, root, parent } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const trashRoot = (await trashRootOf(parent)) as string;
    await rm(join(trashRoot, TEST_USER_ID, TEST_WORKSPACE_ID, entry['id'] as string, 'blob'), { recursive: true, force: true });
    const res = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(res.statusCode).toBe(500);
    const error = errorOf(res);
    expect(error.code).toBe('trash_blob_missing');
    expect(error.details['id']).toBe(entry['id']);
    expect(error.details['originalPath']).toBe('a.md');
    expect((await listTrash(app))['totalCount']).toBe(1);
  });

  it('accepts a restore with no body', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const res = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(200);
    expect(await readFile(join(root, 'a.md'), 'utf8')).toBe('a');
  });
});

describe('DELETE /api/workspace/trash/:id', () => {
  it('purges one entry permanently', async () => {
    const { app, root, parent } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/workspace/trash/${entry['id'] as string}`,
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(200);
    const data = dataOf(res);
    expect(data['id']).toBe(entry['id']);
    expect(data['purged']).toBe(true);
    expect(typeof data['purgedAt']).toBe('string');
    const trashRoot = (await trashRootOf(parent)) as string;
    expect(await exists(join(trashRoot, TEST_USER_ID, TEST_WORKSPACE_ID, entry['id'] as string))).toBe(false);
    expect((await listTrash(app))['totalCount']).toBe(0);
    const again = await app.inject({
      method: 'DELETE',
      url: `/api/workspace/trash/${entry['id'] as string}`,
      headers: { ...AUTH_HEADERS },
    });
    expect(again.statusCode).toBe(404);
    expect(errorOf(again).code).toBe('not_found');
  });

  it('answers 404 for unknown ids and 500 when the blob is gone', async () => {
    const { app, root, parent } = await setup();
    const unknown = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/trash/3f8a2c1e-0000-4000-8000-000000000001',
      headers: { ...AUTH_HEADERS },
    });
    expect(unknown.statusCode).toBe(404);
    expect(errorOf(unknown).code).toBe('not_found');
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const trashRoot = (await trashRootOf(parent)) as string;
    await rm(join(trashRoot, TEST_USER_ID, TEST_WORKSPACE_ID, entry['id'] as string, 'blob'), { recursive: true, force: true });
    const missing = await app.inject({
      method: 'DELETE',
      url: `/api/workspace/trash/${entry['id'] as string}`,
      headers: { ...AUTH_HEADERS },
    });
    expect(missing.statusCode).toBe(500);
    expect(errorOf(missing).code).toBe('trash_blob_missing');
    expect((await listTrash(app))['totalCount']).toBe(1);
  });
});

describe('DELETE /api/workspace/trash', () => {
  it('empties the trash with confirmation', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    await seed(root, 'dir/b.md', 'bb');
    await trashPaths(app, ['a.md', 'dir']);
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ confirm: true }),
    });
    expect(res.statusCode).toBe(200);
    const data = dataOf(res);
    expect(data['purged']).toBe(2);
    expect(data['failed']).toBe(0);
    expect(data['failures']).toEqual([]);
    expect(typeof data['purgedAt']).toBe('string');
    expect((await listTrash(app))['totalCount']).toBe(0);
  });

  it('answers purged 0 for an empty trash', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ confirm: true }),
    });
    expect(res.statusCode).toBe(200);
    expect(dataOf(res)['purged']).toBe(0);
    expect(dataOf(res)['failed']).toBe(0);
  });

  it('requires confirm true', async () => {
    const { app } = await setup();
    const noBody = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS },
    });
    expect(noBody.statusCode).toBe(400);
    expect(errorOf(noBody).code).toBe('confirm_required');
    for (const payload of ['{}', '{"confirm":false}', '{"confirm":"true"}']) {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/workspace/trash',
        headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe('confirm_required');
    }
    const unknown = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ confirm: true, extra: 1 }),
    });
    expect(unknown.statusCode).toBe(400);
    expect(errorOf(unknown).code).toBe('validation_failed');
  });

  it('reports per-entry failures and keeps the failed entries', async () => {
    const { app, root, parent } = await setup();
    await seed(root, 'a.md', 'a');
    await seed(root, 'b.md', 'bb');
    await trashPaths(app, ['a.md', 'b.md']);
    const listed = await listTrash(app);
    const entries = listed['entries'] as Array<Record<string, unknown>>;
    const bad = entries.find((e) => e['originalPath'] === 'a.md') as Record<string, unknown>;
    const trashRoot = (await trashRootOf(parent)) as string;
    await rm(join(trashRoot, TEST_USER_ID, TEST_WORKSPACE_ID, bad['id'] as string, 'blob'), { recursive: true, force: true });
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ confirm: true }),
    });
    expect(res.statusCode).toBe(200);
    const data = dataOf(res);
    expect(data['purged']).toBe(1);
    expect(data['failed']).toBe(1);
    expect(data['failures']).toEqual([{ id: bad['id'], code: 'trash_blob_missing' }]);
    expect((await listTrash(app))['totalCount']).toBe(1);
  });
});

describe('DELETE /api/workspace/file', () => {
  it('moves a file to trash with the contract shape', async () => {
    const { app, root } = await setup();
    await seed(root, 'notes/one.md', '# hello');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=notes/one.md',
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(200);
    const data = dataOf(res);
    expect(data['path']).toBe('notes/one.md');
    expect(data['trashId']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(data['kind']).toBe('file');
    expect(data['entryCount']).toBe(1);
    expect(data['size']).toBe(7);
    expect(typeof data['deletedAt']).toBe('string');
    expect(await exists(join(root, 'notes/one.md'))).toBe(false);
    const listed = await listTrash(app);
    expect(listed['totalCount']).toBe(1);
    const entries = listed['entries'] as Array<Record<string, unknown>>;
    expect(entries[0]?.['id']).toBe(data['trashId']);
    expect(entries[0]?.['originalPath']).toBe('notes/one.md');
  });

  it('rejects permanent=true and leaves the file in place', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=a.md&permanent=true',
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res).code).toBe('invalid_query');
    expect(await readFile(join(root, 'a.md'), 'utf8')).toBe('a');
    expect((await listTrash(app))['totalCount']).toBe(0);
  });

  it('treats permanent=false as a normal move to trash', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=a.md&permanent=false',
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(200);
    expect(dataOf(res)['path']).toBe('a.md');
    expect(await exists(join(root, 'a.md'))).toBe(false);
  });

  it('answers 409 wrong_kind for a folder and leaves it in place', async () => {
    const { app, root } = await setup();
    await seed(root, 'dir/a.md', 'aa');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=dir',
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('wrong_kind');
    expect(await exists(join(root, 'dir/a.md'))).toBe(true);
    expect((await listTrash(app))['totalCount']).toBe(0);
  });

  it('answers 404 on repeat without creating a duplicate trash entry', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    const first = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=a.md',
      headers: { ...AUTH_HEADERS },
    });
    expect(first.statusCode).toBe(200);
    const again = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=a.md',
      headers: { ...AUTH_HEADERS },
    });
    expect(again.statusCode).toBe(404);
    expect(errorOf(again).code).toBe('not_found');
    expect((await listTrash(app))['totalCount']).toBe(1);
  });

  it('answers 404 for a missing path and 400 for invalid paths', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    const missing = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=missing.md',
      headers: { ...AUTH_HEADERS },
    });
    expect(missing.statusCode).toBe(404);
    expect(errorOf(missing).code).toBe('not_found');
    for (const url of [
      '/api/workspace/file?path=../escape.md',
      '/api/workspace/file?path=/abs.md',
      '/api/workspace/file?path=',
      '/api/workspace/file',
    ]) {
      const res = await app.inject({ method: 'DELETE', url, headers: { ...AUTH_HEADERS } });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe('invalid_path');
    }
    expect(await exists(join(root, 'a.md'))).toBe(true);
  });

  it('requires a session and a CSRF token', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    const noSession = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=a.md',
    });
    expect(noSession.statusCode).toBe(401);
    expect(errorOf(noSession).code).toBe('unauthenticated');
    const noCsrf = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=a.md',
      headers: { cookie: AUTH_HEADERS.cookie, origin: TEST_ORIGIN },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(errorOf(noCsrf).code).toBe('csrf_invalid');
    expect(await exists(join(root, 'a.md'))).toBe(true);
  });
});

describe('DELETE /api/workspace/folder', () => {
  it('moves a folder subtree to trash as one entry', async () => {
    const { app, root } = await setup();
    await seed(root, 'dir/a.md', 'aa');
    await seed(root, 'dir/b.md', 'bbb');
    await seed(root, 'dir/sub/c.md', 'cccc');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/folder?path=dir',
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(200);
    const data = dataOf(res);
    expect(data['path']).toBe('dir');
    expect(data['kind']).toBe('folder');
    expect(data['entryCount']).toBe(5);
    expect(data['size']).toBe(9);
    expect(await exists(join(root, 'dir'))).toBe(false);
    expect((await listTrash(app))['totalCount']).toBe(1);
  });

  it('answers 409 wrong_kind for a file and leaves it in place', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/folder?path=a.md',
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('wrong_kind');
    expect(await readFile(join(root, 'a.md'), 'utf8')).toBe('a');
  });

  it('rejects permanent=true and answers 404 on repeat', async () => {
    const { app, root } = await setup();
    await seed(root, 'dir/a.md', 'aa');
    const rejected = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/folder?path=dir&permanent=true',
      headers: { ...AUTH_HEADERS },
    });
    expect(rejected.statusCode).toBe(400);
    expect(errorOf(rejected).code).toBe('invalid_query');
    expect(await exists(join(root, 'dir/a.md'))).toBe(true);
    const first = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/folder?path=dir',
      headers: { ...AUTH_HEADERS },
    });
    expect(first.statusCode).toBe(200);
    const again = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/folder?path=dir',
      headers: { ...AUTH_HEADERS },
    });
    expect(again.statusCode).toBe(404);
    expect(errorOf(again).code).toBe('not_found');
    expect((await listTrash(app))['totalCount']).toBe(1);
  });

  it('requires a session', async () => {
    const { app, root } = await setup();
    await seed(root, 'dir/a.md', 'aa');
    const res = await app.inject({ method: 'DELETE', url: '/api/workspace/folder?path=dir' });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res).code).toBe('unauthenticated');
    expect(await exists(join(root, 'dir/a.md'))).toBe(true);
  });
});

describe('trash and the visible tree', () => {
  it('hides trashed files from list and stat until restored', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const list = await app.inject({
      method: 'GET',
      url: '/api/workspace/list',
      headers: { ...READ_HEADERS },
    });
    expect(list.statusCode).toBe(200);
    expect(dataOf(list)['entries']).toEqual([]);
    const stat = await app.inject({
      method: 'GET',
      url: '/api/workspace/stat?path=a.md',
      headers: { ...READ_HEADERS },
    });
    expect(stat.statusCode).toBe(404);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const restored = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(restored.statusCode).toBe(200);
    const statAgain = await app.inject({
      method: 'GET',
      url: '/api/workspace/stat?path=a.md',
      headers: { ...READ_HEADERS },
    });
    expect(statAgain.statusCode).toBe(200);
  });
});

describe('explicit trash root (F-05-11)', () => {
  it('rejects a TRASH_ROOT symlink that resolves inside the workspace', async () => {
    const { app, root } = await setup(async (parent, workspaceRoot) => {
      const inside = join(workspaceRoot, 'inside');
      await mkdir(inside, { recursive: true });
      const link = join(parent, 'trash-link');
      await symlink(inside, link);
      return link;
    });
    await seed(root, 'a.md', 'a');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=a.md',
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
    expect(await exists(join(root, 'a.md'))).toBe(true);
  });

  it('rejects a missing TRASH_ROOT under a symlink into the workspace', async () => {
    const { app, root } = await setup(async (parent, workspaceRoot) => {
      const inside = join(workspaceRoot, 'inside');
      await mkdir(inside, { recursive: true });
      const link = join(parent, 'trash-link');
      await symlink(inside, link);
      return join(link, 'nested');
    });
    await seed(root, 'a.md', 'a');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/file?path=a.md',
      headers: { ...AUTH_HEADERS },
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
    expect(await exists(join(root, 'a.md'))).toBe(true);
    expect(await exists(join(root, 'inside', 'nested'))).toBe(false);
  });

  it('uses a not-yet-existing TRASH_ROOT on first move and creates nothing on list', async () => {
    let trashRootPath = '';
    const { app, root } = await setup(async (parent) => {
      trashRootPath = join(parent, 'fresh-trash');
      return trashRootPath;
    });
    await seed(root, 'a.md', 'a');
    const listed = await listTrash(app);
    expect(listed['totalCount']).toBe(0);
    expect(await exists(trashRootPath)).toBe(false);
    const { statusCode, data } = await trashPaths(app, ['a.md']);
    expect(statusCode).toBe(200);
    expect(data['moved']).toEqual(['a.md']);
    expect(await exists(trashRootPath)).toBe(true);
    expect((await listTrash(app))['totalCount']).toBe(1);
  });
});

describe('trash isolation per workspace (S-P0-14, AD-1112)', () => {
  it('stores entries in the per-workspace directory, outside the root', async () => {
    const { app, root, parent } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const trashDir = (await trashDirOf(parent)) as string;
    expect(trashDir.endsWith(join(TEST_USER_ID, TEST_WORKSPACE_ID))).toBe(true);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(await exists(join(trashDir, entry['id'] as string, 'blob'))).toBe(true);
    const trashDirB = (await trashDirOf(parent, TEST_USER_ID_B, TEST_WORKSPACE_ID_B)) as string;
    expect(await exists(trashDirB)).toBe(false);
    expect(await exists(join(trashDir, '..', TEST_WORKSPACE_ID_B))).toBe(false);
  });

  it('B sees an empty trash while A has entries', async () => {
    const { app, root } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const listedB = await listTrash(app, '', { ...READ_HEADERS_B });
    expect(listedB['entries']).toEqual([]);
    expect(listedB['totalCount']).toBe(0);
    expect(listedB['totalSize']).toBe(0);
    expect((await listTrash(app))['totalCount']).toBe(1);
  });

  it('B cannot restore an A entry: 404 and the entry stays', async () => {
    const { app, root, parent } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const res = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS_B, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe('not_found');
    expect((await listTrash(app))['totalCount']).toBe(1);
    const trashDir = (await trashDirOf(parent)) as string;
    expect(await exists(join(trashDir, entry['id'] as string, 'blob'))).toBe(true);
    expect(await exists(join(root, 'a.md'))).toBe(false);
  });

  it('B cannot purge an A entry: 404 and the entry stays', async () => {
    const { app, root, parent } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/workspace/trash/${entry['id'] as string}`,
      headers: { ...AUTH_HEADERS_B },
    });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe('not_found');
    const trashDir = (await trashDirOf(parent)) as string;
    expect(await exists(join(trashDir, entry['id'] as string))).toBe(true);
    expect((await listTrash(app))['totalCount']).toBe(1);
  });

  it('purgeAll only purges the caller entries', async () => {
    const { app, root, rootB } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    // B's file lives in B's own per-identity directory (S-P0-13
    // engine); seeding it in A's directory would make B's move
    // answer not_found.
    await seed(rootB, 'b.md', 'bb');
    await trashPaths(app, ['b.md'], { ...AUTH_HEADERS_B });
    expect((await listTrash(app))['totalCount']).toBe(1);
    expect((await listTrash(app, '', { ...READ_HEADERS_B }))['totalCount']).toBe(1);
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS_B, ...JSON_HEADERS },
      payload: JSON.stringify({ confirm: true }),
    });
    expect(res.statusCode).toBe(200);
    expect(dataOf(res)['purged']).toBe(1);
    expect(dataOf(res)['failed']).toBe(0);
    expect((await listTrash(app, '', { ...READ_HEADERS_B }))['totalCount']).toBe(0);
    expect((await listTrash(app))['totalCount']).toBe(1);
  });

  it('A and B entries with the same original path do not collide', async () => {
    const { app, root, rootB } = await setup();
    await seed(root, 'a.md', 'aaa');
    await trashPaths(app, ['a.md']);
    await seed(rootB, 'a.md', 'b');
    await trashPaths(app, ['a.md'], { ...AUTH_HEADERS_B });
    const listedA = await listTrash(app);
    const listedB = await listTrash(app, '', { ...READ_HEADERS_B });
    const entryA = (listedA['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const entryB = (listedB['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(entryA['id']).not.toBe(entryB['id']);
    expect(entryA['size']).toBe(3);
    expect(entryB['size']).toBe(1);
    const restored = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entryA['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(restored.statusCode).toBe(200);
    expect(await readFile(join(root, 'a.md'), 'utf8')).toBe('aaa');
    expect((await listTrash(app))['totalCount']).toBe(0);
    expect((await listTrash(app, '', { ...READ_HEADERS_B }))['totalCount']).toBe(1);
  });

  it('entries with null deletedBy are invisible to their own account (D5)', async () => {
    const { app, root, parent } = await setup();
    await seed(root, 'a.md', 'a');
    await trashPaths(app, ['a.md']);
    const listed = await listTrash(app);
    const entry = (listed['entries'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const trashDir = (await trashDirOf(parent)) as string;
    const metaPath = join(trashDir, entry['id'] as string, 'meta.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    expect(meta['deletedBy']).toBe(TEST_USER_ID);
    meta['deletedBy'] = null;
    await writeFile(metaPath, JSON.stringify(meta), 'utf8');
    expect((await listTrash(app))['totalCount']).toBe(0);
    const restore = await app.inject({
      method: 'POST',
      url: `/api/workspace/trash/${entry['id'] as string}/restore`,
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({}),
    });
    expect(restore.statusCode).toBe(404);
    expect(errorOf(restore).code).toBe('not_found');
    const purge = await app.inject({
      method: 'DELETE',
      url: `/api/workspace/trash/${entry['id'] as string}`,
      headers: { ...AUTH_HEADERS },
    });
    expect(purge.statusCode).toBe(404);
    expect(errorOf(purge).code).toBe('not_found');
    expect(await exists(join(trashDir, entry['id'] as string, 'blob'))).toBe(true);
  });

  it('a principal with no workspace answers 404', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: '/api/workspace/trash',
      headers: { cookie: 'notegen_session=good-session-nows' },
    });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe('not_found');
    const move = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS_NOWS, ...JSON_HEADERS },
      payload: JSON.stringify({ paths: ['a.md'] }),
    });
    expect(move.statusCode).toBe(404);
    expect(errorOf(move).code).toBe('not_found');
  });

  it('an unsafe identity segment answers 503', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: '/api/workspace/trash',
      headers: { cookie: 'notegen_session=good-session-evil' },
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
  });

  it('trash without a resolver answers 503', async () => {
    const { app } = await setup(undefined, null);
    const listed = await app.inject({
      method: 'GET',
      url: '/api/workspace/trash',
      headers: { ...READ_HEADERS },
    });
    expect(listed.statusCode).toBe(503);
    expect(errorOf(listed).code).toBe('service_unavailable');
    const moved = await app.inject({
      method: 'POST',
      url: '/api/workspace/trash',
      headers: { ...AUTH_HEADERS, ...JSON_HEADERS },
      payload: JSON.stringify({ paths: ['a.md'] }),
    });
    expect(moved.statusCode).toBe(503);
    expect(errorOf(moved).code).toBe('service_unavailable');
  });
});
