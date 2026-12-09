// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Deterministic specs for the F2-1 citation foundation: source id
// derivation, validation, DOI/PMID dedupe, stable numbering on first
// map, the unmapped rule, citation map as query, bibliography
// formatting, and the mark bibliography companion row. All specs run
// against the fake repository; Drizzle parity is by construction
// (shared pure builder + mirrored semantics).

import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/plugins/envelope.js';
import {
  buildCitationMap,
  formatBibliography,
  formatBibliographyEntry,
} from '../src/services/citations/bibliography.js';
import { createFakeCitationsRepository } from '../src/services/citations/fake-repository.js';
import type { FactRow, ReferenceRow } from '../src/services/citations/represent.js';
import {
  deriveSourceId,
  isValidDoi,
  normalizeDoi,
} from '../src/services/citations/source-id.js';
import {
  parseCreateFactBody,
  parseCreateReferenceBody,
  parsePatchFactBody,
  parsePatchReferenceBody,
  parseUpsertBibliographyBody,
} from '../src/services/citations/validation.js';

const WS = 'ws-1';
const PROJECT = 'deck-hipospadia';

describe('deriveSourceId', () => {
  it('prefers DOI, normalized lowercase with prefix stripped', () => {
    expect(deriveSourceId({ doi: 'https://doi.org/10.1000/XYZ123', pmid: '42' })).toBe(
      'doi:10.1000/xyz123',
    );
    expect(normalizeDoi('doi:10.1000/ABC')).toBe('10.1000/abc');
    expect(isValidDoi('10.1000/abc')).toBe(true);
    expect(isValidDoi('9.1000/abc')).toBe(false);
  });

  it('falls back to PMID, then PMCID, then URL hash', () => {
    expect(deriveSourceId({ pmid: '12345', pmcid: 'PMC999' })).toBe('pmid:12345');
    expect(deriveSourceId({ pmcid: 'pmc999' })).toBe('pmcid:PMC999');
    const urlId = deriveSourceId({ url: 'https://example.org/paper' });
    expect(urlId.startsWith('url:')).toBe(true);
    expect(urlId).toHaveLength('url:'.length + 64);
    // Same URL, same id (deterministic).
    expect(deriveSourceId({ url: 'https://example.org/paper' })).toBe(urlId);
  });

  it('rejects invalid identifiers instead of falling back silently', () => {
    expect(() => deriveSourceId({ doi: 'not-a-doi', pmid: '42' })).toThrow(ApiError);
    expect(() => deriveSourceId({ pmid: '42x' })).toThrow(ApiError);
    expect(() => deriveSourceId({})).toThrow(ApiError);
  });
});

describe('validation', () => {
  it('parses a reference body and normalizes identifiers', () => {
    const input = parseCreateReferenceBody({
      projectKey: PROJECT,
      title: '  A title  ',
      doi: 'https://doi.org/10.1000/ABC',
      year: 2024,
    });
    expect(input.title).toBe('A title');
    expect(input.doi).toBe('10.1000/abc');
    expect(input.year).toBe(2024);
  });

  it('rejects unknown fields and bad shapes', () => {
    expect(() => parseCreateReferenceBody({ projectKey: PROJECT, bogus: 1 })).toThrow(ApiError);
    expect(() => parseCreateReferenceBody({ doi: '10.1000/abc' })).toThrow(ApiError);
    expect(() =>
      parseCreateReferenceBody({ projectKey: PROJECT, doi: 'nope' }),
    ).toThrow(ApiError);
    expect(() =>
      parseCreateFactBody({ projectKey: PROJECT, text: 'x', score: 101 }),
    ).toThrow(ApiError);
    expect(() =>
      parseCreateFactBody({ projectKey: PROJECT, text: 'x', score: 50, status: 'maybe' }),
    ).toThrow(ApiError);
  });

  it('defaults fact status to unmapped', () => {
    const input = parseCreateFactBody({ projectKey: PROJECT, text: 'A fact.', score: 80 });
    expect(input.status).toBe('unmapped');
  });

  it('parses a bibliography upsert body', () => {
    const input = parseUpsertBibliographyBody({ pmid: '777', oaFlag: true });
    expect(input.pmid).toBe('777');
    expect(input.oaFlag).toBe(true);
  });

  it('parses PATCH bodies and rejects non-patchable fields', () => {
    const refPatch = parsePatchReferenceBody({ title: 'Baru', doi: '10.1000/ABC', year: 2020 });
    expect(refPatch.title).toBe('Baru');
    expect(refPatch.doi).toBe('10.1000/abc');
    expect(refPatch.year).toBe(2020);
    expect(() => parsePatchReferenceBody({ number: 3 })).toThrow(ApiError);
    expect(() => parsePatchReferenceBody({ projectKey: 'x' })).toThrow(ApiError);
    expect(() => parsePatchReferenceBody({ sourceRecordId: 1 })).toThrow(ApiError);
    expect(() => parsePatchReferenceBody({})).not.toThrow();

    const factPatch = parsePatchFactBody({ text: '  Baru  ', score: 55 });
    expect(factPatch.text).toBe('Baru');
    expect(factPatch.score).toBe(55);
    // Status is owned by the mapping lifecycle, not by PATCH.
    expect(() => parsePatchFactBody({ status: 'mapped' })).toThrow(ApiError);
    expect(() => parsePatchFactBody({ score: -1 })).toThrow(ApiError);
    expect(() => parsePatchFactBody({ text: '   ' })).toThrow(ApiError);
    expect(() => parsePatchFactBody({})).not.toThrow();
  });
});

describe('fake repository: dedupe', () => {
  it('returns duplicate on same DOI or PMID in the workspace', async () => {
    const repo = createFakeCitationsRepository(WS);
    const first = await repo.createReference(
      WS,
      parseCreateReferenceBody({ projectKey: PROJECT, doi: '10.1000/abc', title: 'One' }),
    );
    expect(first.duplicate).toBe(false);
    const byDoi = await repo.createReference(
      WS,
      parseCreateReferenceBody({ projectKey: 'other-project', doi: '10.1000/ABC', title: 'Two' }),
    );
    expect(byDoi.duplicate).toBe(true);
    expect(byDoi.row.id).toBe(first.row.id);
    const withPmid = await repo.createReference(
      WS,
      parseCreateReferenceBody({ projectKey: PROJECT, pmid: '555' }),
    );
    const byPmid = await repo.createReference(
      WS,
      parseCreateReferenceBody({ projectKey: PROJECT, pmid: '555', doi: '10.2000/zzz' }),
    );
    expect(byPmid.duplicate).toBe(true);
    expect(byPmid.row.id).toBe(withPmid.row.id);
  });
});

describe('fake repository: stable numbering', () => {
  it('assigns numbers in order of first mapping, never renumbers', async () => {
    const repo = createFakeCitationsRepository(WS);
    const refA = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, doi: '10.1000/a', title: 'A' }),
      )
    ).row;
    const refB = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, doi: '10.1000/b', title: 'B' }),
      )
    ).row;
    const fact = await repo.createFact(
      WS,
      parseCreateFactBody({ projectKey: PROJECT, text: 'Fact.', score: 90, status: 'mapped' }),
    );
    // Map B first: B gets number 1 even though A was created first.
    const mappedB = await repo.mapFactToReference(WS, fact.id, refB.id);
    expect(mappedB.reference.number).toBe(1);
    const mappedA = await repo.mapFactToReference(WS, fact.id, refA.id);
    expect(mappedA.reference.number).toBe(2);
    // Re-mapping is a no-op and keeps the numbers.
    const again = await repo.mapFactToReference(WS, fact.id, refB.id);
    expect(again.reference.number).toBe(1);
    const listed = await repo.listReferences(WS, PROJECT);
    expect(listed.map((row) => row.number)).toEqual([1, 2]);
  });

  it('rejects mapping an unmapped fact and cross-project mapping', async () => {
    const repo = createFakeCitationsRepository(WS);
    const ref = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, doi: '10.1000/a' }),
      )
    ).row;
    const unmapped = await repo.createFact(
      WS,
      parseCreateFactBody({ projectKey: PROJECT, text: 'Unmapped fact.', score: 30 }),
    );
    await expect(repo.mapFactToReference(WS, unmapped.id, ref.id)).rejects.toThrow(ApiError);
    const otherFact = await repo.createFact(
      WS,
      parseCreateFactBody({
        projectKey: 'other-project',
        text: 'Other.',
        score: 90,
        status: 'mapped',
      }),
    );
    await expect(repo.mapFactToReference(WS, otherFact.id, ref.id)).rejects.toThrow(ApiError);
  });
});

describe('fake repository: patch and delete', () => {
  it('patches a reference, keeps absent fields, and bumps updatedAt', async () => {
    const repo = createFakeCitationsRepository(WS);
    const created = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({
          projectKey: PROJECT,
          doi: '10.1000/a',
          title: 'Lama',
          journal: 'J Lama',
        }),
      )
    ).row;
    const patched = await repo.patchReference(
      WS,
      created.id,
      parsePatchReferenceBody({ title: 'Baru' }),
    );
    expect(patched.title).toBe('Baru');
    expect(patched.journal).toBe('J Lama');
    expect(patched.doi).toBe('10.1000/a');
    expect(patched.updatedAt).toBeGreaterThan(created.updatedAt);
    expect(patched.createdAt).toBe(created.createdAt);
    // An empty patch is a no-op that still returns the row.
    const noop = await repo.patchReference(WS, created.id, parsePatchReferenceBody({}));
    expect(noop.title).toBe('Baru');
  });

  it('rejects a PATCH reference DOI/PMID collision with 409', async () => {
    const repo = createFakeCitationsRepository(WS);
    const first = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, doi: '10.1000/a' }),
      )
    ).row;
    const second = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, pmid: '111' }),
      )
    ).row;
    await expect(
      repo.patchReference(WS, second.id, parsePatchReferenceBody({ doi: '10.1000/A' })),
    ).rejects.toThrow(ApiError);
    await expect(
      repo.patchReference(WS, first.id, parsePatchReferenceBody({ pmid: '111' })),
    ).rejects.toThrow(ApiError);
    // Its own identifiers are not a collision.
    const own = await repo.patchReference(
      WS,
      first.id,
      parsePatchReferenceBody({ doi: '10.1000/a' }),
    );
    expect(own.id).toBe(first.id);
  });

  it('patches a fact text/score and keeps its status', async () => {
    const repo = createFakeCitationsRepository(WS);
    const created = await repo.createFact(
      WS,
      parseCreateFactBody({ projectKey: PROJECT, text: 'Lama', score: 10, status: 'mapped' }),
    );
    const patched = await repo.patchFact(
      WS,
      created.id,
      parsePatchFactBody({ score: 95 }),
    );
    expect(patched.text).toBe('Lama');
    expect(patched.score).toBe(95);
    expect(patched.status).toBe('mapped');
    expect(patched.updatedAt).toBeGreaterThan(created.updatedAt);
  });

  it('deletes a reference, drops its links, and never reuses its number', async () => {
    const repo = createFakeCitationsRepository(WS);
    const refA = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, doi: '10.1000/a' }),
      )
    ).row;
    const fact = await repo.createFact(
      WS,
      parseCreateFactBody({ projectKey: PROJECT, text: 'F.', score: 90, status: 'mapped' }),
    );
    const mapped = await repo.mapFactToReference(WS, fact.id, refA.id);
    expect(mapped.reference.number).toBe(1);
    const deleted = await repo.deleteReference(WS, refA.id);
    expect(deleted).toEqual({ id: refA.id, deleted: true });
    await expect(repo.getReference(WS, refA.id)).rejects.toThrow(ApiError);
    await expect(repo.deleteReference(WS, refA.id)).rejects.toThrow(ApiError);
    expect(await repo.getCitationMap(WS, PROJECT)).toEqual([]);
    // The next mapped reference gets number 2, not a reused 1.
    const refB = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, doi: '10.1000/b' }),
      )
    ).row;
    const factB = await repo.createFact(
      WS,
      parseCreateFactBody({ projectKey: PROJECT, text: 'G.', score: 90, status: 'mapped' }),
    );
    const mappedB = await repo.mapFactToReference(WS, factB.id, refB.id);
    expect(mappedB.reference.number).toBe(2);
  });

  it('deletes a fact, drops its links, and 404s afterwards', async () => {
    const repo = createFakeCitationsRepository(WS);
    const ref = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, doi: '10.1000/a' }),
      )
    ).row;
    const fact = await repo.createFact(
      WS,
      parseCreateFactBody({ projectKey: PROJECT, text: 'F.', score: 90, status: 'mapped' }),
    );
    await repo.mapFactToReference(WS, fact.id, ref.id);
    expect(await repo.getCitationMap(WS, PROJECT)).toEqual([{ factId: fact.id, numbers: [1] }]);
    const deleted = await repo.deleteFact(WS, fact.id);
    expect(deleted).toEqual({ id: fact.id, deleted: true });
    await expect(repo.getFact(WS, fact.id)).rejects.toThrow(ApiError);
    await expect(repo.deleteFact(WS, fact.id)).rejects.toThrow(ApiError);
    await expect(repo.patchFact(WS, fact.id, parsePatchFactBody({ text: 'x' }))).rejects.toThrow(
      ApiError,
    );
    expect(await repo.getCitationMap(WS, PROJECT)).toEqual([]);
    // The reference survives the fact delete, still numbered.
    expect((await repo.getReference(WS, ref.id)).number).toBe(1);
  });

  it('rejects patch/delete on unknown ids and a foreign workspace', async () => {
    const repo = createFakeCitationsRepository(WS);
    const missing = '00000000-0000-4000-8000-000000000099';
    await expect(
      repo.patchReference(WS, missing, parsePatchReferenceBody({ title: 'x' })),
    ).rejects.toThrow(ApiError);
    await expect(repo.deleteReference(WS, missing)).rejects.toThrow(ApiError);
    await expect(repo.patchFact(WS, missing, parsePatchFactBody({ text: 'x' }))).rejects.toThrow(
      ApiError,
    );
    await expect(repo.deleteFact(WS, missing)).rejects.toThrow(ApiError);
    await expect(
      repo.deleteReference('other-ws', missing),
    ).rejects.toThrow(ApiError);
  });
});

describe('citation map', () => {
  it('excludes unmapped facts and unnumbered references', async () => {
    const repo = createFakeCitationsRepository(WS);
    const ref = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, doi: '10.1000/a', title: 'A' }),
      )
    ).row;
    const mapped = await repo.createFact(
      WS,
      parseCreateFactBody({ projectKey: PROJECT, text: 'Mapped.', score: 90, status: 'mapped' }),
    );
    const unmapped = await repo.createFact(
      WS,
      parseCreateFactBody({ projectKey: PROJECT, text: 'Unmapped.', score: 20 }),
    );
    await repo.mapFactToReference(WS, mapped.id, ref.id);
    const map = await repo.getCitationMap(WS, PROJECT);
    expect(map).toEqual([{ factId: mapped.id, numbers: [1] }]);
    expect(map.some((entry) => entry.factId === unmapped.id)).toBe(false);
  });

  it('pure builder sorts numbers and skips unnumbered links', () => {
    const fact: FactRow = {
      id: 'f1',
      workspaceId: WS,
      projectKey: PROJECT,
      text: 'x',
      score: 90,
      status: 'mapped',
      createdAt: 1,
      updatedAt: 1,
    };
    const ref = (id: string, number: number | null): ReferenceRow => ({
      id,
      workspaceId: WS,
      projectKey: PROJECT,
      number,
      sourceRecordId: null,
      title: null,
      authors: null,
      journal: null,
      year: null,
      doi: null,
      pmid: null,
      pmcid: null,
      url: null,
      oaFlag: null,
      createdAt: 1,
      updatedAt: 1,
    });
    const map = buildCitationMap(
      [fact],
      [
        { factId: 'f1', referenceId: 'r2' },
        { factId: 'f1', referenceId: 'r1' },
        { factId: 'f1', referenceId: 'r3' },
      ],
      [ref('r1', 2), ref('r2', 1), ref('r3', null)],
    );
    expect(map).toEqual([{ factId: 'f1', numbers: [1, 2] }]);
  });
});

describe('bibliography formatting', () => {
  it('formats numbered entries in number order, skips unnumbered', async () => {
    const repo = createFakeCitationsRepository(WS);
    const ref = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({
          projectKey: PROJECT,
          authors: 'Doe J, Smith A',
          title: 'A study of things',
          journal: 'J Test',
          year: 2024,
          doi: '10.1000/abc',
        }),
      )
    ).row;
    const unnumbered = (
      await repo.createReference(
        WS,
        parseCreateReferenceBody({ projectKey: PROJECT, title: 'Never mapped' }),
      )
    ).row;
    const fact = await repo.createFact(
      WS,
      parseCreateFactBody({ projectKey: PROJECT, text: 'Fact.', score: 90, status: 'mapped' }),
    );
    await repo.mapFactToReference(WS, fact.id, ref.id);
    const listed = await repo.listReferences(WS, PROJECT);
    const text = formatBibliography(listed);
    expect(text).toBe('1. Doe J, Smith A. A study of things. J Test. 2024. doi:10.1000/abc');
    expect(text).not.toContain('Never mapped');
    expect(() => formatBibliographyEntry(unnumbered)).toThrow();
  });
});

describe('mark bibliography companion', () => {
  it('upserts and reads back without touching marks semantics', async () => {
    const repo = createFakeCitationsRepository(WS);
    expect(await repo.getMarkBibliography(WS, 7)).toBeNull();
    const created = await repo.upsertMarkBibliography(
      WS,
      7,
      parseUpsertBibliographyBody({ doi: '10.1000/abc', year: 2023 }),
    );
    expect(created.doi).toBe('10.1000/abc');
    const replaced = await repo.upsertMarkBibliography(
      WS,
      7,
      parseUpsertBibliographyBody({ pmid: '999' }),
    );
    expect(replaced.doi).toBeNull();
    expect(replaced.pmid).toBe('999');
    expect(replaced.createdAt).toBe(created.createdAt);
  });

  it('rejects a foreign workspace', async () => {
    const repo = createFakeCitationsRepository(WS);
    await expect(repo.listReferences('other-ws', PROJECT)).rejects.toThrow(ApiError);
  });
});
