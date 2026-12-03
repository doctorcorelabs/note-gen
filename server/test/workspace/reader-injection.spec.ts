// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Direct reader tests for the injection points V3-06 will use: an
// explicit workspace key for the revision formula and an index
// version lookup. The first two run against the reader directly,
// without the auth hook, to prove the wiring contract before the
// index exists. The route test registers the auth hook: Fase 2,
// S-P0-13 (AD-1112 D2) resolves the workspace identity per request
// from the session principal, so the route needs a principal.

import Fastify from 'fastify';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRevision } from '../../src/lib/revision.js';
import {
  defaultVerifyOrigin,
  readCsrfTokenHeader,
  registerAuthHooks,
  type SessionPrincipal,
} from '../../src/middleware/auth-hook.js';
import { registerWorkspaceReadRoutes } from '../../src/routes/workspace-read.js';
import { createWorkspaceReader } from '../../src/services/workspace/read.js';
import { TEST_USER_ID } from '../helpers/workspace-test-ports.js';

const TEST_ORIGIN = 'https://app.example.invalid';
const TEST_PRINCIPAL: SessionPrincipal = {
  userId: TEST_USER_ID,
  role: 'user',
  sessionId: 'good-session',
};

describe('workspace reader injections', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'v3-04a-inject-'));
    await writeFile(join(dir, 'a.md'), 'hello');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('uses the injected workspace key in revisions', async () => {
    const reader = createWorkspaceReader({ workspaceRoot: dir, workspaceKey: 'ws-uuid-9' });
    const result = await reader.readFile('a.md', undefined);
    expect(result.revision).toBe(buildRevision('ws-uuid-9', 'a.md', 'hello'));
    const statResult = await reader.stat('a.md');
    expect(statResult.revision).toBe(buildRevision('ws-uuid-9', 'a.md', 'hello'));
  });

  it('reports injected versions and omits them when no resolver exists', async () => {
    const withIndex = createWorkspaceReader({
      workspaceRoot: dir,
      resolveVersion: async () => 7,
    });
    expect((await withIndex.stat('a.md')).entry.version).toBe(7);
    expect((await withIndex.readFile('a.md', undefined)).version).toBe(7);
    const listed = await withIndex.list('', {});
    expect(listed.entries[0]?.version).toBe(7);

    const withoutIndex = createWorkspaceReader({ workspaceRoot: dir });
    expect((await withoutIndex.stat('a.md')).entry.version).toBeNull();
    expect((await withoutIndex.readFile('a.md', undefined)).version).toBeNull();
  });

  it('exposes X-Version through the route when a version is injected', async () => {
    const app = Fastify();
    registerAuthHooks(app, {
      verifySession: async ({ sessionId }) => (sessionId === 'good-session' ? TEST_PRINCIPAL : null),
      verifyCsrf: async (request) => readCsrfTokenHeader(request) === 'good-csrf',
      verifyOrigin: defaultVerifyOrigin,
      canonicalOrigin: TEST_ORIGIN,
    });
    // Fase 2, S-P0-13 (AD-1112 D2): the route resolves the identity
    // per request; the revision key is the workspace UUID from the
    // resolver, and the file lives under the identity directory.
    // The workspace id must be a UUID: workspaceRootFor validates
    // identity segments (defense in depth for DB-derived UUIDs).
    const testWorkspaceId = '00000000-0000-4000-8000-000000000009';
    await mkdir(join(dir, TEST_USER_ID, testWorkspaceId), { recursive: true });
    await writeFile(join(dir, TEST_USER_ID, testWorkspaceId, 'a.md'), 'hello');
    await registerWorkspaceReadRoutes(app, {
      workspaceRoot: dir,
      resolveIdentity: async () => ({ workspaceId: testWorkspaceId, userId: TEST_USER_ID, actorId: TEST_USER_ID }),
      resolveVersion: async () => 7,
    });
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/workspace/file?path=a.md',
        headers: { cookie: 'notegen_session=good-session' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-version']).toBe('7');
      expect(res.headers['x-revision']).toBe(buildRevision(testWorkspaceId, 'a.md', 'hello'));
    } finally {
      await app.close();
    }
  });
});
