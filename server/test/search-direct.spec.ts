// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Direct keyword search port (W4-WIRE, production loader) and
// the search wiring through buildApp. The shared engine's
// matching, ranking, snippet, and cursor behavior is pinned by
// search.spec.ts against the fake; this file pins the loader:
// the files walk (dot segments, symlinks, non-Markdown files),
// fail-closed behavior without a database or root, todo text
// extraction, and the fuzzy endpoint riding along through buildApp.
// The live section runs only when SEARCH_DIRECT_DATABASE_URL is
// set, against a scratch database carrying the canonical M8
// schema.

import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.js';
import {
  createDb,
  files,
  markTags,
  marks,
  tags,
  users,
  workspaceMembers,
  workspaces,
  type DbHandle,
} from '../src/db/index.js';
import {
  defaultVerifyOrigin,
  readCsrfTokenHeader,
  type SessionPrincipal,
} from '../src/middleware/auth-hook.js';
import { ApiError } from '../src/plugins/envelope.js';
import {
  bibliographySearchText,
  createDirectKeywordSearchPort,
} from '../src/services/search/direct.js';
import type { KeywordSearchInput } from '../src/services/search/port.js';
import { createDrizzleWorkspaceIdentityResolver } from '../src/services/workspace/reconcile-index-pg.js';
import { testConfig } from './auth/helpers.js';

const TEST_ORIGIN = 'https://app.example.invalid';
const PRINCIPAL: SessionPrincipal = { userId: 'user-1', role: 'user', sessionId: 'sess-1' };

function searchInput(overrides: Partial<KeywordSearchInput> = {}): KeywordSearchInput {
  return {
    principal: PRINCIPAL,
    query: 'jantung',
    scope: 'all',
    tagId: undefined,
    type: undefined,
    cursor: undefined,
    limit: 50,
    ...overrides,
  };
}

async function seedFiles(root: string): Promise<void> {
  await writeFile(join(root, 'jantung.md'), '# Gagal jantung\nTanda gagal jantung kanan.\n');
  await writeFile(join(root, 'obat.md'), 'Furosemid untuk jantung.\n');
  await mkdir(join(root, 'sub'), { recursive: true });
  await writeFile(join(root, 'sub', 'dalam.md'), 'Tidak ada kata kunci di sini.\n');
  await writeFile(join(root, 'notes.txt'), 'jantung dalam berkas txt.\n');
  await mkdir(join(root, '.hidden'), { recursive: true });
  await writeFile(join(root, '.hidden', 'rahasia.md'), 'jantung tersembunyi.\n');
  await symlink(join(root, 'jantung.md'), join(root, 'tautan.md'));
}

describe('direct keyword search port (files scope, no database)', () => {
  let root: string;

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function filesPort(rootOverride?: string) {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-'));
    await seedFiles(root);
    return createDirectKeywordSearchPort({
      workspaceRoot: rootOverride !== undefined ? rootOverride : root,
    });
  }

  it('finds Markdown files by content and name, skipping txt, dot segments, and symlinks', async () => {
    const port = await filesPort();
    const page = await port.search(searchInput({ scope: 'files' }));
    const paths = page.results.map((result) => (result.kind === 'file' ? result.path : '?')).sort();
    expect(paths).toEqual(['jantung.md', 'obat.md']);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    for (const result of page.results) {
      expect(result.kind).toBe('file');
      if (result.kind === 'file') {
        expect(result.version).toBe(0);
        expect(result.contentHash).toMatch(/^[0-9a-f]{64}$/);
        expect(result.snippet.length).toBeLessThanOrEqual(200);
      }
    }
  });

  it('requires every term (AND) and ranks name matches first', async () => {
    const port = await filesPort();
    const both = await port.search(searchInput({ query: 'gagal jantung', scope: 'files' }));
    expect(both.results.map((r) => (r.kind === 'file' ? r.path : '?'))).toEqual(['jantung.md']);
    const ranked = await port.search(searchInput({ query: 'jantung', scope: 'files' }));
    expect(ranked.results[0]?.kind).toBe('file');
    if (ranked.results[0]?.kind === 'file') {
      expect(ranked.results[0].path).toBe('jantung.md');
    }
  });

  it('paginates with opaque cursors replayable under a different limit', async () => {
    const port = await filesPort();
    const first = await port.search(searchInput({ scope: 'files', limit: 1 }));
    expect(first.results).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).not.toBeNull();
    const second = await port.search(
      searchInput({ scope: 'files', limit: 10, cursor: first.nextCursor as string }),
    );
    expect(second.results).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect(second.results[0]).not.toEqual(first.results[0]);
  });

  it('rejects a cursor carried to a different query', async () => {
    const port = await filesPort();
    const first = await port.search(searchInput({ scope: 'files', limit: 1 }));
    await expect(
      port.search(searchInput({ query: 'furosemid', scope: 'files', cursor: first.nextCursor as string })),
    ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_cursor' });
  });

  it('answers 503 for record scope without a database, and for files scope without a root', async () => {
    const port = await filesPort();
    await expect(port.search(searchInput({ scope: 'records' }))).rejects.toMatchObject({
      statusCode: 503,
      code: 'service_unavailable',
    });
    await expect(port.search(searchInput({ scope: 'all' }))).rejects.toMatchObject({
      statusCode: 503,
      code: 'service_unavailable',
    });
    const noRoot = createDirectKeywordSearchPort({
      workspaceRoot: undefined,
    });
    await expect(noRoot.search(searchInput({ scope: 'files' }))).rejects.toMatchObject({
      statusCode: 503,
      code: 'service_unavailable',
    });
  });
});

describe('search wiring through buildApp', () => {
  let app: FastifyInstance | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    if (app !== undefined) {
      await app.close();
      app = undefined;
    }
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  async function wiringApp(): Promise<FastifyInstance> {
    dir = await mkdtemp(join(tmpdir(), 'w4wire-search-app-'));
    app = await buildApp({
      config: testConfig({ workspaceRoot: dir }),
      pool: null,
      version: 'test',
      verifySession: async ({ sessionId }) => (sessionId === 'good-session' ? PRINCIPAL : null),
      verifyCsrf: async (request) => readCsrfTokenHeader(request) === 'good-csrf',
      verifyOrigin: defaultVerifyOrigin,
    });
    return app;
  }

  it('answers 503 for keyword search without a database (default scope all)', async () => {
    const built = await wiringApp();
    const res = await built.inject({
      method: 'GET',
      url: '/api/search?q=jantung',
      headers: { cookie: 'notegen_session=good-session', origin: TEST_ORIGIN },
    });
    expect(res.statusCode).toBe(503);
    expect((res.json() as { error: { code: string } }).error.code).toBe('service_unavailable');
  });

  it('answers 503 for the fuzzy endpoint through buildApp without a database', async () => {
    const built = await wiringApp();
    const res = await built.inject({
      method: 'POST',
      url: '/api/search/fuzzy',
      headers: {
        cookie: 'notegen_session=good-session',
        origin: TEST_ORIGIN,
        'x-csrf-token': 'good-csrf',
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        query: 'ggl jnt',
        items: [{ id: 'record:42', keys: { title: 'Catatan gagal jantung' } }],
        keys: ['title'],
      }),
    });
    // Without a database the workspace cannot be resolved, so the
    // endpoint fails closed before scoring, the same rule as the
    // keyword search test above.
    expect(res.statusCode).toBe(503);
    expect((res.json() as { error: { code: string } }).error.code).toBe('service_unavailable');
  });
});

const PG_URL = process.env.SEARCH_DIRECT_DATABASE_URL;
const describePg = PG_URL === undefined ? describe.skip : describe;

describePg('direct keyword search port over Postgres (live)', () => {
  let handle: DbHandle;
  let root: string;
  let userId: string;
  let workspaceId: string;
  let tagId: number;
  let markIds: number[] = [];

  beforeAll(async () => {
    handle = createDb(PG_URL as string);
    const suffix = `w4wire-${Date.now()}`;
    const userRows = await handle.db
      .insert(users)
      .values({ email: `${suffix}@example.invalid`, passwordHash: 'test-hash' })
      .returning({ id: users.id });
    userId = userRows[0]?.id as string;
    const wsRows = await handle.db
      .insert(workspaces)
      .values({ ownerUserId: userId, name: `${suffix} main` })
      .returning({ id: workspaces.id });
    workspaceId = wsRows[0]?.id as string;
    await handle.db.insert(workspaceMembers).values({ workspaceId, userId, role: 'owner' });
    const tagRows = await handle.db
      .insert(tags)
      .values({ workspaceId, name: 'kardiologi' })
      .returning({ id: tags.id });
    tagId = tagRows[0]?.id as number;
    const markRows = await handle.db
      .insert(marks)
      .values([
        {
          workspaceId,
          tagId,
          type: 'text',
          content: 'Tanda gagal jantung kanan.',
          desc: 'Gagal jantung',
          url: '',
        },
        {
          workspaceId,
          tagId,
          type: 'todo',
          content: JSON.stringify({
            title: 'Beli furosemid',
            description: 'Untuk pasien jantung',
            priority: 'high',
            completed: false,
          }),
          desc: 'Beli furosemid',
          url: '',
        },
        {
          workspaceId,
          tagId,
          type: 'text',
          content: 'jantung yang sudah dihapus.',
          desc: 'Sampah',
          url: '',
          deletedAt: new Date(),
        },
      ])
      .returning({ id: marks.id });
    markIds = markRows.map((row) => row.id);
    for (const markId of markIds) {
      await handle.db.insert(markTags).values({ markId, tagId, workspaceId });
    }
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-live-'));
    // S-P0-13: files live under the resolved identity's own
    // directory, not the parent root.
    await mkdir(join(root, userId, workspaceId), { recursive: true });
    await writeFile(join(root, userId, workspaceId, 'jantung.md'), 'Gagal jantung di berkas.\n');
    await handle.db.insert(files).values({
      workspaceId,
      path: 'jantung.md',
      contentHash: '0'.repeat(64),
      sizeBytes: 26,
      version: 7,
      mimeType: 'text/markdown',
    });
  });

  afterAll(async () => {
    await handle.db.delete(markTags).where(eq(markTags.workspaceId, workspaceId));
    for (const markId of markIds) {
      await handle.db.delete(marks).where(eq(marks.id, markId));
    }
    await handle.db.delete(files).where(eq(files.workspaceId, workspaceId));
    await handle.db.delete(tags).where(eq(tags.id, tagId));
    await handle.db.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, workspaceId));
    await handle.db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await handle.db.delete(users).where(eq(users.id, userId));
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });

  function livePort() {
    const principal: SessionPrincipal = { userId, role: 'user', sessionId: 'sess-live' };
    return {
      principal,
      port: createDirectKeywordSearchPort({
        db: handle.db,
        workspaceRoot: root,
        resolveIdentity: createDrizzleWorkspaceIdentityResolver(handle.db),
      }),
    };
  }

  it('searches records by desc/content, excludes trash, and honors the tag filter', async () => {
    const { principal, port } = livePort();
    const page = await port.search(searchInput({ principal, scope: 'records' }));
    const ids = page.results
      .map((r) => (r.kind === 'record' ? r.id : -1))
      .sort((a, b) => a - b);
    expect(ids).toEqual([markIds[0] as number, markIds[1] as number]);
    const tagged = await port.search(searchInput({ principal, scope: 'records', tagId }));
    expect(tagged.results).toHaveLength(2);
    const otherTag = await port.search(
      searchInput({ principal, scope: 'records', tagId: tagId + 100000 }),
    );
    expect(otherTag.results).toHaveLength(0);
  });

  it('matches todos over title and description, not over JSON envelope keys', async () => {
    const { principal, port } = livePort();
    const byDescription = await port.search(
      searchInput({ principal, query: 'pasien', scope: 'records' }),
    );
    expect(byDescription.results.map((r) => (r.kind === 'record' ? r.id : -1))).toEqual([
      markIds[1],
    ]);
    const byEnvelopeKey = await port.search(
      searchInput({ principal, query: 'completed', scope: 'records' }),
    );
    expect(byEnvelopeKey.results).toHaveLength(0);
  });

  it('fills file versions from the index when the database is available', async () => {
    const { principal, port } = livePort();
    const page = await port.search(searchInput({ principal, scope: 'files' }));
    expect(page.results).toHaveLength(1);
    const hit = page.results[0];
    expect(hit?.kind).toBe('file');
    if (hit?.kind === 'file') {
      expect(hit.path).toBe('jantung.md');
      expect(hit.version).toBe(7);
    }
  });

  it('answers 404 for a principal with no workspace, for every scope', async () => {
    const { port } = livePort();
    const stranger: SessionPrincipal = {
      userId: '00000000-0000-4000-8000-000000000000',
      role: 'user',
      sessionId: 'sess-stranger',
    };
    for (const scope of ['records', 'files', 'all'] as const) {
      let caught: unknown;
      try {
        await port.search(searchInput({ principal: stranger, scope }));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ApiError);
      expect((caught as ApiError).statusCode).toBe(404);
      expect((caught as ApiError).code).toBe('not_found');
    }
  });
});

describe('direct keyword search port degradation (F-15-03)', () => {
  let root: string;

  afterEach(async () => {
    await chmod(join(root, 'rahasia.md'), 0o644).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  // chmod 000 only makes a file unreadable for a non-root reader:
  // as root the read still succeeds, so the premise of this test
  // does not hold there and it is skipped instead of failing on
  // an environmental fact. Non-root runs still exercise it.
  it.skipIf(process.getuid?.() === 0)(
    'reports degraded true when a matching file cannot be read',
    async () => {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-'));
    await writeFile(join(root, 'terbuka.md'), 'gagal jantung terbuka', 'utf8');
    await writeFile(join(root, 'rahasia.md'), 'gagal jantung rahasia', 'utf8');
    await chmod(join(root, 'rahasia.md'), 0o000);
    const port = createDirectKeywordSearchPort({
      workspaceRoot: root,
    });
    const page = await port.search(searchInput({ query: 'gagal jantung', scope: 'files' }));
    expect(page.degraded).toBe(true);
    expect(page.results.length).toBe(1);
  });

  it('keeps degraded false when only rule-based skips happen', async () => {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-'));
    await seedFiles(root);
    const port = createDirectKeywordSearchPort({
      workspaceRoot: root,
    });
    const page = await port.search(searchInput({ query: 'gagal jantung', scope: 'files' }));
    expect(page.degraded).toBe(false);
    expect(page.results.length).toBe(1);
  });

  it('reports degraded true when the version map fails', async () => {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-'));
    const identityA = {
      workspaceId: '22222222-2222-4222-8222-222222222222',
      userId: '11111111-1111-4111-8111-111111111111',
      actorId: undefined,
    };
    // S-P0-13: the file lives under the resolved identity's own
    // directory; the version lookup fails but the content still
    // comes from disk.
    await mkdir(join(root, identityA.userId, identityA.workspaceId), { recursive: true });
    await writeFile(
      join(root, identityA.userId, identityA.workspaceId, 'terbuka.md'),
      'gagal jantung terbuka',
      'utf8',
    );
    const failingDb = {
      select: () => {
        throw new Error('db down');
      },
    };
    const port = createDirectKeywordSearchPort({
      workspaceRoot: root,
      db: failingDb as never,
      resolveIdentity: async () => identityA,
    });
    const page = await port.search(searchInput({ query: 'gagal jantung', scope: 'files' }));
    expect(page.degraded).toBe(true);
    expect(page.results.length).toBe(1);
  });
});

describe('direct keyword search port identity gate (S-P0-15 / DA22-03)', () => {
  let root: string;

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // A database handle is present (stub: never reached, because
  // the identity gate answers before any database use), so the
  // port must resolve identity for every scope before scanning.
  function gatedPort(
    resolveIdentity: () => Promise<{
      workspaceId: string;
      userId: string;
      actorId: string | undefined;
    } | null>,
    workspaceRoot: string | undefined,
  ) {
    return createDirectKeywordSearchPort({
      workspaceRoot,
      db: {} as never,
      resolveIdentity,
    });
  }

  it('answers 404 for scope files when identity is null, without scanning', async () => {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-gate-'));
    await writeFile(join(root, 'jantung.md'), 'gagal jantung di berkas.\n');
    const port = gatedPort(async () => null, root);
    await expect(port.search(searchInput({ scope: 'files' }))).rejects.toMatchObject({
      statusCode: 404,
      code: 'not_found',
    });
    await expect(port.search(searchInput({ scope: 'all' }))).rejects.toMatchObject({
      statusCode: 404,
      code: 'not_found',
    });
    await expect(port.search(searchInput({ scope: 'records' }))).rejects.toMatchObject({
      statusCode: 404,
      code: 'not_found',
    });
  });

  it('answers 404 for scope files when identity is null even without a workspace root', async () => {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-gate-'));
    const port = gatedPort(async () => null, undefined);
    await expect(port.search(searchInput({ scope: 'files' }))).rejects.toMatchObject({
      statusCode: 404,
      code: 'not_found',
    });
  });

  it('never swallows a resolution failure into a degraded scan', async () => {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-gate-'));
    await writeFile(join(root, 'jantung.md'), 'gagal jantung di berkas.\n');
    const port = gatedPort(async () => {
      throw new Error('identity down');
    }, root);
    await expect(port.search(searchInput({ scope: 'files' }))).rejects.toThrow('identity down');
    await expect(port.search(searchInput({ scope: 'all' }))).rejects.toThrow('identity down');
  });
});

describe('direct keyword search port per-workspace isolation (S1/S2/F8)', () => {
  let root: string;

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const IDENTITY_A = {
    workspaceId: '22222222-2222-4222-8222-222222222222',
    userId: '11111111-1111-4111-8111-111111111111',
    actorId: undefined,
  };
  const IDENTITY_B = {
    workspaceId: '44444444-4444-4444-8444-444444444444',
    userId: '33333333-3333-4333-8333-333333333333',
    actorId: undefined,
  };
  const PRINCIPAL_A: SessionPrincipal = { userId: 'user-a', role: 'user', sessionId: 'sess-a' };
  const PRINCIPAL_B: SessionPrincipal = { userId: 'user-b', role: 'user', sessionId: 'sess-b' };

  // Fake database handle answering empty record and version
  // sets: the isolation question is the file walk, and records
  // are already filtered by workspaceId in loadRecordItems.
  const emptyDb = {
    select: () => ({
      from: () => ({
        leftJoin: () => ({ where: async () => [] }),
        where: async () => [],
      }),
    }),
  };

  async function isolatedPort() {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-isolation-'));
    await mkdir(join(root, IDENTITY_A.userId, IDENTITY_A.workspaceId), { recursive: true });
    await mkdir(join(root, IDENTITY_B.userId, IDENTITY_B.workspaceId), { recursive: true });
    await writeFile(
      join(root, IDENTITY_A.userId, IDENTITY_A.workspaceId, 'rahasia-a.md'),
      'penanda rahasia milik A.\n',
      'utf8',
    );
    await writeFile(
      join(root, IDENTITY_B.userId, IDENTITY_B.workspaceId, 'milik-b.md'),
      'penanda biasa milik B.\n',
      'utf8',
    );
    return createDirectKeywordSearchPort({
      db: emptyDb as never,
      workspaceRoot: root,
      resolveIdentity: async (principal) => {
        if (principal.userId === 'user-a') return IDENTITY_A;
        if (principal.userId === 'user-b') return IDENTITY_B;
        return null;
      },
    });
  }

  it('never returns another workspace files to B, for scopes files and all (S1/S2)', async () => {
    const port = await isolatedPort();
    for (const scope of ['files', 'all'] as const) {
      const pageB = await port.search(
        searchInput({ principal: PRINCIPAL_B, query: 'rahasia', scope }),
      );
      expect(pageB.results).toHaveLength(0);
      const pageA = await port.search(
        searchInput({ principal: PRINCIPAL_A, query: 'rahasia', scope }),
      );
      expect(pageA.results).toHaveLength(1);
      const hit = pageA.results[0];
      expect(hit?.kind).toBe('file');
      if (hit?.kind === 'file') {
        // Relative to the caller own root: no owner UUID leaks.
        expect(hit.path).toBe('rahasia-a.md');
      }
    }
  });

  it('still returns the caller own files (K2 control)', async () => {
    const port = await isolatedPort();
    const page = await port.search(
      searchInput({ principal: PRINCIPAL_B, query: 'biasa', scope: 'files' }),
    );
    expect(page.results).toHaveLength(1);
    expect(page.results[0]?.kind).toBe('file');
    if (page.results[0]?.kind === 'file') {
      expect(page.results[0].path).toBe('milik-b.md');
    }
  });
});

describe('direct keyword search port extensionless files (PB3)', () => {
  let root: string;

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function filesPort() {
    return createDirectKeywordSearchPort({
      workspaceRoot: root,
    });
  }

  it('finds an extensionless text file by content', async () => {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-'));
    await writeFile(join(root, 'catatanpolos'), 'gagal jantung polos', 'utf8');
    await writeFile(join(root, 'jantung.md'), 'gagal jantung markdown', 'utf8');
    const page = await filesPort().search(searchInput({ query: 'gagal jantung', scope: 'files' }));
    const paths = page.results.map((r) => (r.kind === 'file' ? r.path : '?')).sort();
    expect(paths).toEqual(['catatanpolos', 'jantung.md']);
    expect(page.degraded).toBe(false);
  });

  it('skips extensionless binary files without degrading', async () => {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-'));
    // 'gagal' bytes followed by NUL and invalid UTF-8: the DA-5c
    // text probe must reject it.
    await writeFile(join(root, 'binerpolos'), Buffer.from([0x67, 0x61, 0x67, 0x61, 0x6c, 0x00, 0xff, 0xfe]));
    await writeFile(join(root, 'rusakpolos'), Buffer.from([0xff, 0xfe, 0x67, 0x61, 0x67, 0x61, 0x6c]));
    const page = await filesPort().search(searchInput({ query: 'gagal', scope: 'files' }));
    expect(page.results).toHaveLength(0);
    expect(page.degraded).toBe(false);
  });

  it('still skips dotted non-Markdown files', async () => {
    root = await mkdtemp(join(tmpdir(), 'w4wire-search-'));
    await writeFile(join(root, 'notes.txt'), 'gagal jantung txt', 'utf8');
    const page = await filesPort().search(searchInput({ query: 'gagal jantung', scope: 'files' }));
    expect(page.results).toHaveLength(0);
    expect(page.degraded).toBe(false);
  });
});

describe('bibliography search text (F2-1 structured records)', () => {
  it('includes identifiers in raw and prefixed form', () => {
    const text = bibliographySearchText({
      bibTitle: 'Studi hipospadia',
      bibAuthors: 'Doe J',
      bibJournal: 'J Urol',
      bibYear: 2024,
      bibDoi: '10.1000/abc',
      bibPmid: '12345678',
      bibPmcid: 'PMC1234567',
    });
    expect(text).toContain('Studi hipospadia');
    expect(text).toContain('10.1000/abc');
    expect(text).toContain('doi:10.1000/abc');
    expect(text).toContain('12345678');
    expect(text).toContain('PMID: 12345678');
    expect(text).toContain('PMC1234567');
    expect(text).toContain('2024');
  });

  it('is empty when the record has no bibliography row', () => {
    expect(
      bibliographySearchText({
        bibTitle: null,
        bibAuthors: null,
        bibJournal: null,
        bibYear: null,
        bibDoi: null,
        bibPmid: null,
        bibPmcid: null,
      }),
    ).toBe('');
  });
});
