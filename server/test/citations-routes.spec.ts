// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Citations routes over the in-memory fake repository (F2-1 wave
// G-F2-1b). Standalone app with the frozen plugins, mirroring
// records-routes.spec.ts: proves the HTTP surface, envelope
// shapes, duplicate semantics, and the mapping flow without a
// database. Service semantics themselves are pinned by
// citations-service.spec.ts.

import Fastify, { LogController, type FastifyInstance, type LightMyRequestResponse } from 'fastify';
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
import { registerCitationsRoutes } from '../src/routes/citations.js';
import {
  createFakeCitationsRepository,
  type FakeCitationsRepository,
} from '../src/services/citations/fake-repository.js';

const TEST_ORIGIN = 'https://app.example.invalid';
const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const TEST_PRINCIPAL: SessionPrincipal = { userId: 'user-1', role: 'user', sessionId: 'sess-1' };

interface Fixture {
  app: FastifyInstance;
  repository: FakeCitationsRepository;
}

let fixture: Fixture | undefined;

const verifySession: VerifySessionFn = async ({ sessionId }) =>
  sessionId === 'good-session' ? TEST_PRINCIPAL : null;

async function setup(): Promise<Fixture> {
  const repository = createFakeCitationsRepository(WORKSPACE_ID);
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
  await registerCitationsRoutes(app, {
    citations: repository,
    resolveWorkspaceId: async () => WORKSPACE_ID,
  });
  await app.ready();
  fixture = { app, repository };
  return fixture;
}

beforeEach(() => {
  fixture = undefined;
});

afterEach(async () => {
  if (fixture !== undefined) {
    await fixture.app.close();
    fixture = undefined;
  }
});

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    cookie: 'notegen_session=good-session',
    origin: TEST_ORIGIN,
    'x-csrf-token': 'good-csrf',
    'content-type': 'application/json',
    ...extra,
  };
}

// Mutations without a body must not carry a JSON content-type:
// Fastify answers 400 for an empty body under application/json.
function authHeadersNoBody(): Record<string, string> {
  return {
    cookie: 'notegen_session=good-session',
    origin: TEST_ORIGIN,
    'x-csrf-token': 'good-csrf',
  };
}

function dataOf<T>(response: LightMyRequestResponse): T {
  const body = response.json() as { ok: boolean; data: T };
  expect(body.ok).toBe(true);
  return body.data;
}

interface ApiReferenceShape {
  id: string;
  projectKey: string;
  number: number | null;
  title: string | null;
  journal: string | null;
  doi: string | null;
  duplicate?: boolean;
}

interface ApiFactShape {
  id: string;
  text: string;
  status: string;
  score: number;
}

describe('citations routes', () => {
  it('creates a reference (201), dedupes by DOI (200 duplicate), lists by project', async () => {
    const { app } = await setup();
    const first = await app.inject({
      method: 'POST',
      url: '/api/citations/references',
      headers: authHeaders(),
      payload: { projectKey: 'deck-hipospadia', title: 'Studi A', doi: '10.1000/ABC' },
    });
    expect(first.statusCode).toBe(201);
    const created = dataOf<ApiReferenceShape>(first);
    expect(created.doi).toBe('10.1000/abc');
    expect(created.number).toBeNull();

    const second = await app.inject({
      method: 'POST',
      url: '/api/citations/references',
      headers: authHeaders(),
      payload: { projectKey: 'deck-hipospadia', title: 'Studi A lagi', doi: 'https://doi.org/10.1000/abc' },
    });
    expect(second.statusCode).toBe(200);
    const dup = dataOf<ApiReferenceShape>(second);
    expect(dup.id).toBe(created.id);
    expect(dup.duplicate).toBe(true);

    const list = await app.inject({
      method: 'GET',
      url: '/api/citations/projects/deck-hipospadia/references',
      headers: authHeaders(),
    });
    expect(list.statusCode).toBe(200);
    const items = dataOf<{ items: ApiReferenceShape[] }>(list).items;
    expect(items).toHaveLength(1);
  });

  it('maps a fact, assigns the number, and serves bibliography + citation map', async () => {
    const { app } = await setup();
    const refRes = await app.inject({
      method: 'POST',
      url: '/api/citations/references',
      headers: authHeaders(),
      payload: {
        projectKey: 'deck-hipospadia',
        title: 'Studi A',
        authors: 'Doe J',
        journal: 'J Urol',
        year: 2024,
        doi: '10.1000/abc',
      },
    });
    const reference = dataOf<ApiReferenceShape>(refRes);
    const factRes = await app.inject({
      method: 'POST',
      url: '/api/citations/facts',
      headers: authHeaders(),
      payload: { projectKey: 'deck-hipospadia', text: 'Fakta satu', score: 90, status: 'mapped' },
    });
    expect(factRes.statusCode).toBe(201);
    const fact = dataOf<ApiFactShape>(factRes);

    const mapRes = await app.inject({
      method: 'POST',
      url: `/api/citations/facts/${fact.id}/map`,
      headers: authHeaders(),
      payload: { referenceId: reference.id },
    });
    expect(mapRes.statusCode).toBe(200);
    const mapped = dataOf<{ reference: ApiReferenceShape }>(mapRes);
    expect(mapped.reference.number).toBe(1);

    const bibRes = await app.inject({
      method: 'GET',
      url: '/api/citations/projects/deck-hipospadia/bibliography',
      headers: authHeaders(),
    });
    const bib = dataOf<{ text: string }>(bibRes);
    expect(bib.text).toContain('1. Doe J. Studi A. J Urol. 2024. doi:10.1000/abc');

    const mapListRes = await app.inject({
      method: 'GET',
      url: '/api/citations/projects/deck-hipospadia/map',
      headers: authHeaders(),
    });
    const mapList = dataOf<{ entries: Array<{ factId: string; numbers: number[] }> }>(mapListRes);
    expect(mapList.entries).toEqual([{ factId: fact.id, numbers: [1] }]);
  });

  it('rejects mapping an unmapped fact with 409 and keeps it out of the map', async () => {
    const { app } = await setup();
    const refRes = await app.inject({
      method: 'POST',
      url: '/api/citations/references',
      headers: authHeaders(),
      payload: { projectKey: 'deck-x', doi: '10.1000/xyz' },
    });
    const reference = dataOf<ApiReferenceShape>(refRes);
    const factRes = await app.inject({
      method: 'POST',
      url: '/api/citations/facts',
      headers: authHeaders(),
      payload: { projectKey: 'deck-x', text: 'Fakta lemah', score: 40 },
    });
    const fact = dataOf<ApiFactShape>(factRes);
    expect(fact.status).toBe('unmapped');

    const mapRes = await app.inject({
      method: 'POST',
      url: `/api/citations/facts/${fact.id}/map`,
      headers: authHeaders(),
      payload: { referenceId: reference.id },
    });
    expect(mapRes.statusCode).toBe(409);
  });

  it('answers 404 for unknown ids and 401 without a session', async () => {
    const { app } = await setup();
    const unknown = await app.inject({
      method: 'GET',
      url: '/api/citations/references/00000000-0000-4000-8000-000000000099',
      headers: authHeaders(),
    });
    expect(unknown.statusCode).toBe(404);
    const badShape = await app.inject({
      method: 'GET',
      url: '/api/citations/references/not-a-uuid',
      headers: authHeaders(),
    });
    expect(badShape.statusCode).toBe(404);
    const anonymous = await app.inject({
      method: 'GET',
      url: '/api/citations/projects/deck-x/references',
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it('rejects unknown body fields (K-09)', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/citations/references',
      headers: authHeaders(),
      payload: { projectKey: 'deck-x', doi: '10.1000/abc', surprise: true },
    });
    expect(res.statusCode).toBe(400);
  });

  it('patches a reference and the change persists on GET', async () => {
    const { app } = await setup();
    const created = dataOf<ApiReferenceShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/references',
        headers: authHeaders(),
        payload: { projectKey: 'deck-patch', title: 'Judul lama', doi: '10.1000/abc' },
      }),
    );
    const patchedRes = await app.inject({
      method: 'PATCH',
      url: `/api/citations/references/${created.id}`,
      headers: authHeaders(),
      payload: { title: 'Judul baru', journal: 'J Baru' },
    });
    expect(patchedRes.statusCode).toBe(200);
    const patched = dataOf<ApiReferenceShape>(patchedRes);
    expect(patched.title).toBe('Judul baru');
    expect(patched.journal).toBe('J Baru');
    expect(patched.doi).toBe('10.1000/abc');

    const reread = dataOf<ApiReferenceShape>(
      await app.inject({
        method: 'GET',
        url: `/api/citations/references/${created.id}`,
        headers: authHeaders(),
      }),
    );
    expect(reread.title).toBe('Judul baru');
    expect(reread.journal).toBe('J Baru');
  });

  it('rejects a PATCH reference that collides on DOI with 409', async () => {
    const { app } = await setup();
    const first = dataOf<ApiReferenceShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/references',
        headers: authHeaders(),
        payload: { projectKey: 'deck-patch', doi: '10.1000/aaa' },
      }),
    );
    const second = dataOf<ApiReferenceShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/references',
        headers: authHeaders(),
        payload: { projectKey: 'deck-patch', doi: '10.1000/bbb' },
      }),
    );
    const collision = await app.inject({
      method: 'PATCH',
      url: `/api/citations/references/${second.id}`,
      headers: authHeaders(),
      payload: { doi: '10.1000/AAA' },
    });
    expect(collision.statusCode).toBe(409);
    // Patching a reference with its own DOI is not a collision.
    const ownDoi = await app.inject({
      method: 'PATCH',
      url: `/api/citations/references/${first.id}`,
      headers: authHeaders(),
      payload: { doi: 'https://doi.org/10.1000/aaa', title: 'Tetap satu' },
    });
    expect(ownDoi.statusCode).toBe(200);
    expect(dataOf<ApiReferenceShape>(ownDoi).title).toBe('Tetap satu');
  });

  it('rejects bad PATCH reference bodies with 400 and guards with 404/401', async () => {
    const { app } = await setup();
    const created = dataOf<ApiReferenceShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/references',
        headers: authHeaders(),
        payload: { projectKey: 'deck-patch', doi: '10.1000/abc' },
      }),
    );
    // number, projectKey and sourceRecordId are not patchable.
    for (const payload of [
      { number: 5 },
      { projectKey: 'deck-lain' },
      { sourceRecordId: 9 },
      { year: 99 },
      { doi: 'bukan-doi' },
    ]) {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/citations/references/${created.id}`,
        headers: authHeaders(),
        payload,
      });
      expect(res.statusCode).toBe(400);
    }
    const unknown = await app.inject({
      method: 'PATCH',
      url: '/api/citations/references/00000000-0000-4000-8000-000000000099',
      headers: authHeaders(),
      payload: { title: 'x' },
    });
    expect(unknown.statusCode).toBe(404);
    const anonymous = await app.inject({
      method: 'PATCH',
      url: `/api/citations/references/${created.id}`,
      payload: { title: 'x' },
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it('patches a fact and the change persists on GET', async () => {
    const { app } = await setup();
    const created = dataOf<ApiFactShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/facts',
        headers: authHeaders(),
        payload: { projectKey: 'deck-patch', text: 'Teks lama', score: 40 },
      }),
    );
    const patchedRes = await app.inject({
      method: 'PATCH',
      url: `/api/citations/facts/${created.id}`,
      headers: authHeaders(),
      payload: { text: 'Teks baru', score: 85 },
    });
    expect(patchedRes.statusCode).toBe(200);
    const patched = dataOf<ApiFactShape>(patchedRes);
    expect(patched.text).toBe('Teks baru');
    expect(patched.score).toBe(85);
    expect(patched.status).toBe('unmapped');

    const reread = dataOf<ApiFactShape>(
      await app.inject({
        method: 'GET',
        url: `/api/citations/facts/${created.id}`,
        headers: authHeaders(),
      }),
    );
    expect(reread.text).toBe('Teks baru');
    expect(reread.score).toBe(85);
  });

  it('rejects PATCH fact with status or bad score (400) and guards with 404/401', async () => {
    const { app } = await setup();
    const created = dataOf<ApiFactShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/facts',
        headers: authHeaders(),
        payload: { projectKey: 'deck-patch', text: 'Teks', score: 40 },
      }),
    );
    // Status is owned by the mapping lifecycle, not by PATCH.
    const withStatus = await app.inject({
      method: 'PATCH',
      url: `/api/citations/facts/${created.id}`,
      headers: authHeaders(),
      payload: { status: 'mapped' },
    });
    expect(withStatus.statusCode).toBe(400);
    const badScore = await app.inject({
      method: 'PATCH',
      url: `/api/citations/facts/${created.id}`,
      headers: authHeaders(),
      payload: { score: 101 },
    });
    expect(badScore.statusCode).toBe(400);
    const unknown = await app.inject({
      method: 'PATCH',
      url: '/api/citations/facts/00000000-0000-4000-8000-000000000099',
      headers: authHeaders(),
      payload: { text: 'x' },
    });
    expect(unknown.statusCode).toBe(404);
    const anonymous = await app.inject({
      method: 'PATCH',
      url: `/api/citations/facts/${created.id}`,
      payload: { text: 'x' },
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it('deletes a reference, drops it from the map, and a repeat DELETE is 404', async () => {
    const { app } = await setup();
    const reference = dataOf<ApiReferenceShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/references',
        headers: authHeaders(),
        payload: { projectKey: 'deck-del', title: 'Akan dihapus', doi: '10.1000/del' },
      }),
    );
    const fact = dataOf<ApiFactShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/facts',
        headers: authHeaders(),
        payload: { projectKey: 'deck-del', text: 'Fakta', score: 90, status: 'mapped' },
      }),
    );
    await app.inject({
      method: 'POST',
      url: `/api/citations/facts/${fact.id}/map`,
      headers: authHeaders(),
      payload: { referenceId: reference.id },
    });
    const before = dataOf<{ entries: Array<{ factId: string; numbers: number[] }> }>(
      await app.inject({
        method: 'GET',
        url: '/api/citations/projects/deck-del/map',
        headers: authHeaders(),
      }),
    );
    expect(before.entries).toEqual([{ factId: fact.id, numbers: [1] }]);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/citations/references/${reference.id}`,
      headers: authHeadersNoBody(),
    });
    expect(deleted.statusCode).toBe(200);
    const body = dataOf<{ id: string; deleted: boolean; permanent: boolean }>(deleted);
    expect(body).toEqual({ id: reference.id, deleted: true, permanent: true });

    const gone = await app.inject({
      method: 'GET',
      url: `/api/citations/references/${reference.id}`,
      headers: authHeaders(),
    });
    expect(gone.statusCode).toBe(404);
    // The link cascades: the fact leaves the citation map.
    const after = dataOf<{ entries: Array<{ factId: string; numbers: number[] }> }>(
      await app.inject({
        method: 'GET',
        url: '/api/citations/projects/deck-del/map',
        headers: authHeaders(),
      }),
    );
    expect(after.entries).toEqual([]);
    // A repeated DELETE answers 404, not an idempotent 200.
    const repeat = await app.inject({
      method: 'DELETE',
      url: `/api/citations/references/${reference.id}`,
      headers: authHeadersNoBody(),
    });
    expect(repeat.statusCode).toBe(404);
    const anonymous = await app.inject({
      method: 'DELETE',
      url: `/api/citations/references/${reference.id}`,
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it('deletes a fact, drops it from the map, and a repeat DELETE is 404', async () => {
    const { app } = await setup();
    const reference = dataOf<ApiReferenceShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/references',
        headers: authHeaders(),
        payload: { projectKey: 'deck-del', doi: '10.1000/del2' },
      }),
    );
    const fact = dataOf<ApiFactShape>(
      await app.inject({
        method: 'POST',
        url: '/api/citations/facts',
        headers: authHeaders(),
        payload: { projectKey: 'deck-del', text: 'Fakta', score: 90, status: 'mapped' },
      }),
    );
    await app.inject({
      method: 'POST',
      url: `/api/citations/facts/${fact.id}/map`,
      headers: authHeaders(),
      payload: { referenceId: reference.id },
    });

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/citations/facts/${fact.id}`,
      headers: authHeadersNoBody(),
    });
    expect(deleted.statusCode).toBe(200);
    expect(dataOf<{ id: string; deleted: boolean; permanent: boolean }>(deleted)).toEqual({
      id: fact.id,
      deleted: true,
      permanent: true,
    });
    const gone = await app.inject({
      method: 'GET',
      url: `/api/citations/facts/${fact.id}`,
      headers: authHeaders(),
    });
    expect(gone.statusCode).toBe(404);
    const after = dataOf<{ entries: Array<{ factId: string; numbers: number[] }> }>(
      await app.inject({
        method: 'GET',
        url: '/api/citations/projects/deck-del/map',
        headers: authHeaders(),
      }),
    );
    expect(after.entries).toEqual([]);
    const repeat = await app.inject({
      method: 'DELETE',
      url: `/api/citations/facts/${fact.id}`,
      headers: authHeadersNoBody(),
    });
    expect(repeat.statusCode).toBe(404);
  });
});
