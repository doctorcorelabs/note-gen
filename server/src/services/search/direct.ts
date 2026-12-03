// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Direct keyword search port (W4-WIRE, production): loads real
// candidates and runs the shared engine from port.ts. Records
// come from the marks tables, files come from a tree walk over
// the workspace root. There is no search index in MVP: every
// request scans the workspace's active records and Markdown
// files. That is the honest interim shape until the V3-06
// index-backed port lands; the loader is the only part an
// index replaces, because the engine and the routes are
// index-agnostic.
//
// Scoping and failure behavior:
// - S-P0-15 (DA22-03, desain isolasi 4.3) + S-P0-13 (DA22-01,
// desain isolasi 4.1): when a database handle is present,
// identity is resolved FIRST, for EVERY scope, before any
// record load or file scan, and a principal with no accessible
// workspace answers the generic 404 (AD-08), exactly like the
// records path does today. A resolution failure is never
// swallowed and scanning never continues past it. The file
// walk then covers ONLY the resolved identity's own root
// (`workspaceRootFor`, `<parent>/<userId>/<workspaceId>/`),
// so a valid identity B never sees files of A (S1/S2/F8 in
// jendela-j2-integrasi.md): records were already filtered by
// workspaceId, files are now filtered by the same identity
// through the directory itself. Hit paths are relative to the
// caller's own root, so no owner UUID ever leaks in a result.
// - Records scope (and scope "all") requires a database handle:
//   without one the port answers 503, because partial results
//   that silently omit every record would mislead. Trash
//   (deletedAt set) is never loaded.
// - Files scope requires a workspace root: without one it
//   answers 503. File versions come from the files index when a
//   database handle and a resolvable workspace are available;
//   otherwise versions are 0 ("unknown"). A failed version
//   lookup never fails a files search: the content comes from
//   disk, and versions are auxiliary guard metadata.
// - Without a database handle there is no identity to resolve,
//   so the no-database fallback stays as documented in
//   search.registration.ts: records scope answers 503, files
//   scope is served from disk with unknown versions. That
//   fallback is reachable only where no account system exists;
//   the identity gate above applies in every deployment that
//   has one.
// - The walk follows the reconcile scanner's rules: dot-leading
//   names and symlinks are skipped, `.md` files are read
//   (case-sensitive, matching the read service), extensionless
//   files are read when they pass the read service's text probe
//   (fatal UTF-8 decode + NUL check, DA-5c), and a file that
//   cannot be read is skipped rather than failing the search.
// - Todo records match over their parsed title + description,
//   not over the raw JSON envelope (S-05 convention); a todo
//   whose content is not JSON matches over the raw content, the
//   same legacy tolerance the read path applies. The extraction
//   happens in the loader, so the shared engine and the fake
//   keep their exact behavior.

import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { files, markBibliography, markTags, marks, type Database } from '../../db/index.js';
import { contentHash } from '../../lib/revision.js';
import { ApiError } from '../../plugins/envelope.js';
import { ensureWorkspaceRoot } from '../workspace/roots.js';
import type {
  WorkspaceIdentity,
  WorkspaceIdentityResolver,
} from '../workspace/write-ports.js';
import {
  executeKeywordSearch,
  type FakeSearchItem,
  type KeywordSearchInput,
  type KeywordSearchPort,
  type SearchPage,
} from './port.js';

export interface DirectKeywordSearchPortDeps {
  db?: Database;
  // The PARENT workspace root (AD-1112 D1): one subdirectory per
  // workspace. The port never scans this root itself when a
  // database handle is present; it scans only the resolved
  // identity's own directory under it.
  workspaceRoot: string | undefined;
  // Full identity resolver (S-P0-13/15): the port needs userId
  // as well as workspaceId to derive the per-workspace root.
  // Required whenever db is present; an unwired resolver fails
  // closed 503, never a degraded scan.
  resolveIdentity?: WorkspaceIdentityResolver;
}

function searchableContent(type: string, content: string): string {
  if (type !== 'todo') {
    return content;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const title = typeof record['title'] === 'string' ? record['title'] : '';
      const description = typeof record['description'] === 'string' ? record['description'] : '';
      const combined = `${title} ${description}`.trim();
      return combined === '' ? content : combined;
    }
  } catch {
    // Legacy non-JSON todo content: match the raw text.
  }
  return content;
}

// Searchable text contributed by a record's bibliographic companion
// row (F2-1 structured records): title, authors, journal, year, and
// the DOI/PMID/PMCID identifiers in raw and prefixed form, so a
// keyword search for an identifier finds the structured record.
// Pure and exported for specs; the loader appends it to the record
// content the engine matches over.
export function bibliographySearchText(row: {
  bibTitle: string | null;
  bibAuthors: string | null;
  bibJournal: string | null;
  bibYear: number | null;
  bibDoi: string | null;
  bibPmid: string | null;
  bibPmcid: string | null;
}): string {
  const parts: string[] = [];
  if (row.bibTitle !== null && row.bibTitle !== '') parts.push(row.bibTitle);
  if (row.bibAuthors !== null && row.bibAuthors !== '') parts.push(row.bibAuthors);
  if (row.bibJournal !== null && row.bibJournal !== '') parts.push(row.bibJournal);
  if (row.bibYear !== null) parts.push(String(row.bibYear));
  if (row.bibDoi !== null && row.bibDoi !== '') {
    parts.push(row.bibDoi);
    parts.push(`doi:${row.bibDoi}`);
  }
  if (row.bibPmid !== null && row.bibPmid !== '') {
    parts.push(row.bibPmid);
    parts.push(`PMID: ${row.bibPmid}`);
  }
  if (row.bibPmcid !== null && row.bibPmcid !== '') parts.push(row.bibPmcid);
  return parts.join(' ');
}

async function loadRecordItems(db: Database, workspaceId: string): Promise<FakeSearchItem[]> {
  let rows;
  let tagRows;
  try {
    rows = await db
      .select({
        id: marks.id,
        tagId: marks.tagId,
        type: marks.type,
        content: marks.content,
        url: marks.url,
        desc: marks.desc,
        createdAt: marks.createdAt,
        updatedAt: marks.updatedAt,
        bibTitle: markBibliography.title,
        bibAuthors: markBibliography.authors,
        bibJournal: markBibliography.journal,
        bibYear: markBibliography.year,
        bibDoi: markBibliography.doi,
        bibPmid: markBibliography.pmid,
        bibPmcid: markBibliography.pmcid,
      })
      .from(marks)
      .leftJoin(markBibliography, eq(markBibliography.markId, marks.id))
      .where(and(eq(marks.workspaceId, workspaceId), isNull(marks.deletedAt)));
    tagRows = await db
      .select({ markId: markTags.markId, tagId: markTags.tagId })
      .from(markTags)
      .where(eq(markTags.workspaceId, workspaceId));
  } catch {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  const tagsByMark = new Map<number, number[]>();
  for (const row of tagRows) {
    const list = tagsByMark.get(row.markId) ?? [];
    list.push(row.tagId);
    tagsByMark.set(row.markId, list);
  }
  return rows.map((row) => {
    const content = row.content ?? '';
    const tagIds = [row.tagId, ...(tagsByMark.get(row.id) ?? [])].filter(
      (tagId, index, all) => all.indexOf(tagId) === index,
    );
    const bibText = bibliographySearchText(row);
    const searchable = searchableContent(row.type, content);
    return {
      kind: 'record',
      id: row.id,
      title: row.desc ?? '',
      content: bibText === '' ? searchable : `${searchable} ${bibText}`.trim(),
      // DA-6 F-15-02 (option C): Fase 1 stores no original file
      // name for records (file records keep the asset key in url),
      // so fileName stays empty and is not a matched field.
      fileName: '',
      type: row.type,
      // DA11-18: marks.tagId is the primary tag (NOT NULL); it
      // leads tagIds by construction, and rides explicitly as
      // tagId so navigation never guesses from the array.
      tagId: row.tagId,
      tagIds,
      url: row.url ?? '',
      updatedAt: row.updatedAt.getTime(),
      createdAt: row.createdAt.getTime(),
    } satisfies FakeSearchItem;
  });
}

async function loadVersionMap(db: Database, workspaceId: string): Promise<Map<string, number>> {
  const rows = await db
    .select({ path: files.path, version: files.version })
    .from(files)
    .where(and(eq(files.workspaceId, workspaceId), isNull(files.deletedAt)));
  const versions = new Map<string, number>();
  for (const row of rows) {
    versions.set(row.path, row.version);
  }
  return versions;
}

async function loadFileItems(
  workspaceRoot: string,
  versions: ReadonlyMap<string, number>,
): Promise<{ items: FakeSearchItem[]; skipped: number }> {
  let rootReal: string;
  try {
    rootReal = await realpath(workspaceRoot);
    const rootStats = await stat(rootReal);
    if (!rootStats.isDirectory()) {
      throw ApiError.serviceUnavailable('The workspace is not available.');
    }
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    throw ApiError.serviceUnavailable('The workspace is not available.');
  }
  const items: FakeSearchItem[] = [];
  // DA-2 (F-15-03): count only error-driven skips (readdir,
  // lstat, readFile failures). Rule-based skips below (dot
  // segments, symlinks, dotted non-.md names, extensionless
  // files that fail the text probe) are not degradation.
  let skipped = 0;
  const stack: string[] = [''];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    const currentFs = current === '' ? rootReal : join(rootReal, ...current.split('/'));
    let dirents;
    try {
      dirents = await readdir(currentFs, { withFileTypes: true });
    } catch {
      skipped += 1;
      continue;
    }
    for (const dirent of dirents) {
      if (dirent.name.startsWith('.')) {
        continue;
      }
      const childPath = current === '' ? dirent.name : `${current}/${dirent.name}`;
      const childFs = join(currentFs, dirent.name);
      let childStats;
      try {
        childStats = await lstat(childFs);
      } catch {
        skipped += 1;
        continue;
      }
      if (childStats.isSymbolicLink()) {
        continue;
      }
      if (childStats.isDirectory()) {
        stack.push(childPath);
        continue;
      }
      if (!childStats.isFile()) {
        continue;
      }
      // PB3: extensionless names (final segment without a dot, the
      // read service's DA-5c candidate rule) join the loader when
      // their bytes pass the same text probe; dotted non-.md names
      // stay skipped.
      const isMarkdown = childPath.endsWith('.md');
      const isExtensionless = !dirent.name.includes('.');
      if (!isMarkdown && !isExtensionless) {
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = await readFile(childFs);
      } catch {
        skipped += 1;
        continue;
      }
      let content: string;
      if (isExtensionless) {
        try {
          content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          continue;
        }
        if (content.includes('\0')) {
          continue;
        }
      } else {
        content = bytes.toString('utf8');
      }
      items.push({
        kind: 'file',
        path: childPath,
        content,
        contentHash: contentHash(bytes),
        version: versions.get(childPath) ?? 0,
        updatedAt: Math.floor(childStats.mtimeMs),
      });
    }
  }
  return { items, skipped };
}

export function createDirectKeywordSearchPort(
  deps: DirectKeywordSearchPortDeps,
): KeywordSearchPort {
  return {
    async search(input: KeywordSearchInput): Promise<SearchPage> {
      const needsRecords = input.scope !== 'files';
      const needsFiles = input.scope !== 'records';
      // S-P0-15 (DA22-03, desain isolasi 4.3) + S-P0-13 (DA22-01,
      // desain isolasi 4.1): resolve the FULL identity FIRST,
      // for every scope, before any record load or file scan. A
      // null identity answers the generic 404, exactly like the
      // records path does today; a resolution failure
      // propagates and is never swallowed into a degraded scan.
      // Without a database handle there is no identity to
      // resolve, so only the records scope fails closed here
      // (503); the files scope keeps its documented no-database
      // fallback (served from disk, unknown versions).
      let identity: WorkspaceIdentity | null = null;
      if (deps.db !== undefined) {
        if (deps.resolveIdentity === undefined) {
          throw ApiError.serviceUnavailable('The database is not available.');
        }
        identity = await deps.resolveIdentity(input.principal);
        if (identity === null) {
          throw ApiError.notFound();
        }
      } else if (needsRecords) {
        throw ApiError.serviceUnavailable('The database is not available.');
      }
      const workspaceId = identity?.workspaceId ?? null;
      const items: FakeSearchItem[] = [];
      let degraded = false;
      if (needsRecords && deps.db !== undefined && workspaceId !== null) {
        items.push(...(await loadRecordItems(deps.db, workspaceId)));
      }
      if (needsFiles) {
        if (deps.workspaceRoot === undefined) {
          throw ApiError.serviceUnavailable('The workspace is not available.');
        }
        // The walk covers only the resolved identity's own
        // directory. ensureWorkspaceRoot creates the (empty)
        // per-workspace directory for a fresh workspace, the
        // same rule the file routes apply, so a first search
        // answers empty instead of 503; the parent root itself
        // is never created and never scanned.
        const fileRoot =
          identity !== null
            ? await ensureWorkspaceRoot(deps.workspaceRoot, identity)
            : deps.workspaceRoot;
        let versions: ReadonlyMap<string, number> = new Map();
        if (deps.db !== undefined && workspaceId !== null) {
          try {
            versions = await loadVersionMap(deps.db, workspaceId);
          } catch {
            versions = new Map();
            degraded = true;
          }
        }
        const loaded = await loadFileItems(fileRoot, versions);
        items.push(...loaded.items);
        if (loaded.skipped > 0) degraded = true;
      }
      return { ...executeKeywordSearch(items, input), degraded };
    },
  };
}
