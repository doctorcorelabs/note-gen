// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// In-memory implementation of the citations repository, for specs
// only. It mirrors the Drizzle implementation's observable semantics
// (DOI/PMID dedupe, stable numbering on first map, unmapped rule,
// citation map as query) without a database. It must never be wired
// into production.
//
// The fake owns one workspace per instance; the workspaceId argument
// is accepted for interface compatibility and checked for equality.
// Ids and timestamps come from monotonic counters so ordering is
// deterministic in specs. Marks are not modeled: mark bibliography
// methods accept any positive mark id (existence is a Drizzle-side
// concern proven by the FK).

import { ApiError } from '../../plugins/envelope.js';
import { buildCitationMap, type FactReferenceLink } from './bibliography.js';
import type {
  CitationMapEntry,
  FactRow,
  MarkBibliographyRow,
  ReferenceRow,
} from './represent.js';
import { sortReferences } from './represent.js';
import type {
  CitationsRepository,
  CreateReferenceResult,
  DeleteResult,
  MapFactResult,
} from './repository.js';
import type {
  BibliographicInput,
  CreateFactInput,
  CreateReferenceInput,
  PatchFactInput,
} from './validation.js';

export type FakeCitationsRepository = CitationsRepository;

function referenceNotFound(): ApiError {
  return ApiError.notFound('The reference was not found in this workspace.');
}

function factNotFound(): ApiError {
  return ApiError.notFound('The fact was not found in this workspace.');
}

export function createFakeCitationsRepository(workspaceId: string): FakeCitationsRepository {
  const referencesStore = new Map<string, ReferenceRow>();
  const factsStore = new Map<string, FactRow>();
  const links: FactReferenceLink[] = [];
  const bibliographyStore = new Map<number, MarkBibliographyRow>();
  // High-water mark per project: numbers are never reused, even if a
  // numbered reference were removed (no delete exists in this port,
  // but the counter keeps the invariant explicit).
  const nextNumberByProject = new Map<string, number>();
  let idCounter = 0;
  let clock = 1_700_000_000_000;

  function now(): number {
    clock += 1;
    return clock;
  }

  function nextId(): string {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  }

  function checkWorkspace(requested: string): void {
    if (requested !== workspaceId) {
      throw ApiError.notFound();
    }
  }

  function findDuplicate(input: CreateReferenceInput): ReferenceRow | undefined {
    for (const row of referencesStore.values()) {
      if (input.doi !== undefined && row.doi === input.doi) return row;
      if (input.pmid !== undefined && row.pmid === input.pmid) return row;
    }
    return undefined;
  }

  return {
    async createReference(
      requestedWorkspaceId: string,
      input: CreateReferenceInput,
    ): Promise<CreateReferenceResult> {
      checkWorkspace(requestedWorkspaceId);
      const existing = findDuplicate(input);
      if (existing !== undefined) {
        return { row: { ...existing }, duplicate: true };
      }
      const timestamp = now();
      const row: ReferenceRow = {
        id: nextId(),
        workspaceId,
        projectKey: input.projectKey,
        number: null,
        sourceRecordId: input.sourceRecordId ?? null,
        title: input.title ?? null,
        authors: input.authors ?? null,
        journal: input.journal ?? null,
        year: input.year ?? null,
        doi: input.doi ?? null,
        pmid: input.pmid ?? null,
        pmcid: input.pmcid ?? null,
        url: input.url ?? null,
        oaFlag: input.oaFlag ?? null,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      referencesStore.set(row.id, row);
      return { row: { ...row }, duplicate: false };
    },

    async getReference(
      requestedWorkspaceId: string,
      referenceId: string,
    ): Promise<ReferenceRow> {
      checkWorkspace(requestedWorkspaceId);
      const row = referencesStore.get(referenceId);
      if (row === undefined) throw referenceNotFound();
      return { ...row };
    },

    async listReferences(
      requestedWorkspaceId: string,
      projectKey: string,
    ): Promise<ReferenceRow[]> {
      checkWorkspace(requestedWorkspaceId);
      return sortReferences(
        [...referencesStore.values()]
          .filter((row) => row.projectKey === projectKey)
          .map((row) => ({ ...row })),
      );
    },

    async patchReference(
      requestedWorkspaceId: string,
      referenceId: string,
      input: BibliographicInput,
    ): Promise<ReferenceRow> {
      checkWorkspace(requestedWorkspaceId);
      const current = referencesStore.get(referenceId);
      if (current === undefined) throw referenceNotFound();
      const merged = {
        title: input.title ?? current.title,
        authors: input.authors ?? current.authors,
        journal: input.journal ?? current.journal,
        year: input.year ?? current.year,
        doi: input.doi ?? current.doi,
        pmid: input.pmid ?? current.pmid,
        pmcid: input.pmcid ?? current.pmcid,
        url: input.url ?? current.url,
        oaFlag: input.oaFlag ?? current.oaFlag,
      };
      for (const other of referencesStore.values()) {
        if (other.id === referenceId) continue;
        if (
          (merged.doi !== null && other.doi !== null && other.doi === merged.doi) ||
          (merged.pmid !== null && other.pmid !== null && other.pmid === merged.pmid)
        ) {
          throw new ApiError(
            409,
            'already_exists',
            'Another reference already carries the same DOI or PMID.',
            { details: { referenceId: other.id } },
          );
        }
      }
      const updated: ReferenceRow = { ...current, ...merged, updatedAt: now() };
      referencesStore.set(referenceId, updated);
      return { ...updated };
    },

    // Links are removed here to mirror the FK ON DELETE CASCADE in
    // Postgres. The high-water counter is deliberately NOT reset:
    // a deleted number is never reused.
    async deleteReference(
      requestedWorkspaceId: string,
      referenceId: string,
    ): Promise<DeleteResult> {
      checkWorkspace(requestedWorkspaceId);
      if (!referencesStore.has(referenceId)) throw referenceNotFound();
      referencesStore.delete(referenceId);
      for (let i = links.length - 1; i >= 0; i--) {
        if (links[i]?.referenceId === referenceId) links.splice(i, 1);
      }
      return { id: referenceId, deleted: true };
    },

    async createFact(
      requestedWorkspaceId: string,
      input: CreateFactInput,
    ): Promise<FactRow> {
      checkWorkspace(requestedWorkspaceId);
      const timestamp = now();
      const row: FactRow = {
        id: nextId(),
        workspaceId,
        projectKey: input.projectKey,
        text: input.text,
        score: input.score,
        status: input.status,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      factsStore.set(row.id, row);
      return { ...row };
    },

    async getFact(requestedWorkspaceId: string, factId: string): Promise<FactRow> {
      checkWorkspace(requestedWorkspaceId);
      const row = factsStore.get(factId);
      if (row === undefined) throw factNotFound();
      return { ...row };
    },

    async patchFact(
      requestedWorkspaceId: string,
      factId: string,
      input: PatchFactInput,
    ): Promise<FactRow> {
      checkWorkspace(requestedWorkspaceId);
      const current = factsStore.get(factId);
      if (current === undefined) throw factNotFound();
      const updated: FactRow = {
        ...current,
        text: input.text ?? current.text,
        score: input.score ?? current.score,
        updatedAt: now(),
      };
      factsStore.set(factId, updated);
      return { ...updated };
    },

    // Links are removed here to mirror the FK ON DELETE CASCADE in
    // Postgres.
    async deleteFact(requestedWorkspaceId: string, factId: string): Promise<DeleteResult> {
      checkWorkspace(requestedWorkspaceId);
      if (!factsStore.has(factId)) throw factNotFound();
      factsStore.delete(factId);
      for (let i = links.length - 1; i >= 0; i--) {
        if (links[i]?.factId === factId) links.splice(i, 1);
      }
      return { id: factId, deleted: true };
    },

    async listFacts(requestedWorkspaceId: string, projectKey: string): Promise<FactRow[]> {
      checkWorkspace(requestedWorkspaceId);
      return [...factsStore.values()]
        .filter((row) => row.projectKey === projectKey)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((row) => ({ ...row }));
    },

    async mapFactToReference(
      requestedWorkspaceId: string,
      factId: string,
      referenceId: string,
    ): Promise<MapFactResult> {
      checkWorkspace(requestedWorkspaceId);
      const fact = factsStore.get(factId);
      if (fact === undefined) throw factNotFound();
      const reference = referencesStore.get(referenceId);
      if (reference === undefined) throw referenceNotFound();
      if (fact.projectKey !== reference.projectKey) {
        throw ApiError.validation('The fact and reference belong to different projects.');
      }
      if (fact.status !== 'mapped') {
        throw new ApiError(
          409,
          'invalid_operation',
          'An unmapped fact cannot be mapped to a reference.',
          { details: { factId } },
        );
      }
      const alreadyLinked = links.some(
        (link) => link.factId === factId && link.referenceId === referenceId,
      );
      if (!alreadyLinked) {
        links.push({ factId, referenceId });
      }
      if (reference.number === null) {
        const next = nextNumberByProject.get(reference.projectKey) ?? 1;
        reference.number = next;
        reference.updatedAt = now();
        nextNumberByProject.set(reference.projectKey, next + 1);
      }
      return { fact: { ...fact }, reference: { ...reference } };
    },

    async getCitationMap(
      requestedWorkspaceId: string,
      projectKey: string,
    ): Promise<CitationMapEntry[]> {
      checkWorkspace(requestedWorkspaceId);
      const facts = [...factsStore.values()].filter((row) => row.projectKey === projectKey);
      const references = [...referencesStore.values()].filter(
        (row) => row.projectKey === projectKey,
      );
      return buildCitationMap(facts, links, references);
    },

    async upsertMarkBibliography(
      requestedWorkspaceId: string,
      markId: number,
      input: BibliographicInput,
    ): Promise<MarkBibliographyRow> {
      checkWorkspace(requestedWorkspaceId);
      const existing = bibliographyStore.get(markId);
      const timestamp = now();
      const row: MarkBibliographyRow = {
        markId,
        workspaceId,
        title: input.title ?? null,
        authors: input.authors ?? null,
        journal: input.journal ?? null,
        year: input.year ?? null,
        doi: input.doi ?? null,
        pmid: input.pmid ?? null,
        pmcid: input.pmcid ?? null,
        url: input.url ?? null,
        oaFlag: input.oaFlag ?? null,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      bibliographyStore.set(markId, row);
      return { ...row };
    },

    async getMarkBibliography(
      requestedWorkspaceId: string,
      markId: number,
    ): Promise<MarkBibliographyRow | null> {
      checkWorkspace(requestedWorkspaceId);
      const row = bibliographyStore.get(markId);
      return row === undefined ? null : { ...row };
    },

    async findMarkBibliographyByIdentifier(
      requestedWorkspaceId: string,
      identifier: { doi?: string | undefined; pmid?: string | undefined },
    ): Promise<MarkBibliographyRow | null> {
      checkWorkspace(requestedWorkspaceId);
      for (const row of bibliographyStore.values()) {
        if (identifier.doi !== undefined && row.doi === identifier.doi) {
          return { ...row };
        }
        if (
          identifier.doi === undefined &&
          identifier.pmid !== undefined &&
          row.pmid === identifier.pmid
        ) {
          return { ...row };
        }
      }
      return null;
    },
  };
}
