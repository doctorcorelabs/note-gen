// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// A-7 acceptance spec (desain-record-search.md A-7, G-F2-6 W4-A):
// keyword search and the record list filter share one matching
// rule, the one V1-14 8.3 already states: containment, "BUKAN
// pencocokan substring parsial di tengah kata dan BUKAN stemming".
// A term matches only at a word start; terms combine with AND
// across fields. The spec covers Indonesian and English terms,
// including common affixed words, in both directions (a match
// that must happen, and a mid-word occurrence that must not).
//
// Run: `pnpm --dir server test -- search-matching-a7.spec.ts`

import { describe, expect, it } from 'vitest';
import type { SessionPrincipal } from '../src/middleware/auth-hook.js';
import { scanList, type ListScanRow } from '../src/services/records/list-scan.js';
import type { ListQuery } from '../src/services/records/validation.js';
import {
  createFakeKeywordSearchPort,
  type FakeSearchItem,
  type KeywordSearchInput,
} from '../src/services/search/port.js';

const PRINCIPAL: SessionPrincipal = { userId: 'user-1', role: 'user', sessionId: 'sess-1' };

function searchInput(query: string): KeywordSearchInput {
  return {
    principal: PRINCIPAL,
    query,
    scope: 'all',
    tagId: undefined,
    type: undefined,
    cursor: undefined,
    limit: 50,
  };
}

function recordItem(overrides: Partial<FakeSearchItem> & { id: number }): FakeSearchItem {
  return {
    kind: 'record',
    title: '',
    content: '',
    fileName: '',
    type: 'text',
    tagIds: [],
    url: '',
    updatedAt: 1794660000000,
    createdAt: 1794650000000,
    ...overrides,
  } as FakeSearchItem;
}

function searchIds(items: readonly FakeSearchItem[], query: string): Promise<number[]> {
  const port = createFakeKeywordSearchPort(items);
  return port
    .search(searchInput(query))
    .then((page) => page.results.map((result) => (result.kind === 'record' ? result.id : -1)));
}

describe('A-7 word-start matching (DA-11-04 + DA-26-07)', () => {
  it('matches a word-start prefix, not a mid-word occurrence (ID)', async () => {
    const items = [
      recordItem({ id: 1, title: 'Catatan harian', content: 'jadwal hari ini' }),
      recordItem({ id: 2, title: 'Rapat', content: 'pencatatan rapat kemarin' }),
    ];
    expect(await searchIds(items, 'catat')).toEqual([1]);
  });

  it('does not match a mid-word occurrence (EN)', async () => {
    const items = [
      recordItem({ id: 1, title: 'Notes', content: 'concatenate the strings' }),
    ];
    expect(await searchIds(items, 'cat')).toEqual([]);
  });

  it('matches a word-start prefix in English', async () => {
    const items = [
      recordItem({ id: 1, title: 'Notebook', content: 'daily notes' }),
      recordItem({ id: 2, title: 'Values', content: 'denote the value' }),
    ];
    expect(await searchIds(items, 'note')).toEqual([1]);
  });

  it('distinguishes an affixed Indonesian word by word start', async () => {
    const items = [
      recordItem({ id: 1, title: 'Tulisan', content: 'tulisan tangan' }),
      recordItem({ id: 2, title: 'Kegiatan', content: 'menulis laporan' }),
    ];
    expect(await searchIds(items, 'tulis')).toEqual([1]);
  });

  it('requires every term somewhere (AND across fields)', async () => {
    const items = [
      recordItem({ id: 1, title: 'gagal', content: 'jantung kanan' }),
      recordItem({ id: 2, title: 'gagal', content: 'ginjal akut' }),
    ];
    expect(await searchIds(items, 'gagal jantung')).toEqual([1]);
  });

  it('ranks an exact-phrase match above terms-apart', async () => {
    const items = [
      recordItem({ id: 1, title: 'gagal', content: 'jantung kanan' }),
      recordItem({ id: 2, title: 'gagal jantung', content: 'gagal jantung akut' }),
    ];
    expect(await searchIds(items, 'gagal jantung')).toEqual([2, 1]);
  });

  it('matches case-insensitively', async () => {
    const items = [
      recordItem({ id: 1, title: 'Catatan gagal jantung', content: 'tanda gagal jantung' }),
    ];
    expect(await searchIds(items, 'GAGAL JANTUNG')).toEqual([1]);
  });

  it('highlights only word-start occurrences in the snippet', async () => {
    const items = [
      recordItem({
        id: 1,
        title: 'Rapat',
        content: 'pencatatan rapat dan catatan harian',
      }),
    ];
    const port = createFakeKeywordSearchPort(items);
    const page = await port.search(searchInput('catat'));
    expect(page.results).toHaveLength(1);
    const result = page.results[0];
    expect(result).toBeDefined();
    if (result === undefined || result.kind !== 'record') {
      throw new Error('expected a record result');
    }
    // One highlight: the "catat" at the start of "catatan", not
    // the one inside "pencatatan".
    expect(result.snippetMatches).toHaveLength(1);
    const match = result.snippetMatches[0];
    expect(match).toBeDefined();
    expect(result.snippet.slice(match!.start, match!.end)).toBe('catat');
    expect(result.snippet.slice(0, match!.start)).toContain('catatan');
  });
});

function scanRow(overrides: Partial<ListScanRow> & { id: number }): ListScanRow {
  return {
    workspaceId: 'ws-1',
    type: 'text',
    content: '',
    desc: '',
    url: '',
    tagId: 1,
    tagIds: [1],
    version: 1,
    deletedAt: null,
    sourceId: null,
    createdAt: 1000,
    updatedAt: 1000,
    tagNames: ['Idea'],
    ...overrides,
  };
}

const BASE_QUERY: ListQuery = {
  status: 'active',
  tagId: undefined,
  tagIds: undefined,
  tagInclude: undefined,
  tagExclude: undefined,
  tagMatch: 'all',
  types: undefined,
  q: undefined,
  createdAfter: undefined,
  createdBefore: undefined,
  sort: 'created_desc',
  limit: 50,
  cursor: undefined,
};

describe('A-7 list filter q (DA-11-04 + DA-26-07)', () => {
  it('matches AND across terms that live in different fields', () => {
    const rows = [
      scanRow({ id: 1, desc: 'gagal', content: 'jantung kanan' }),
      scanRow({ id: 2, desc: 'gagal', content: 'ginjal akut' }),
    ];
    const page = scanList(rows, { ...BASE_QUERY, q: 'gagal jantung' }, new Map());
    expect(page.items.map((item) => item.id)).toEqual([1]);
  });

  it('does not match a mid-word occurrence', () => {
    const rows = [
      scanRow({ id: 1, content: 'pencatatan rapat kemarin' }),
      scanRow({ id: 2, content: 'catatan harian' }),
    ];
    const page = scanList(rows, { ...BASE_QUERY, q: 'catat' }, new Map());
    expect(page.items.map((item) => item.id)).toEqual([2]);
  });

  it('keeps word-start prefix matching (buy in buying)', () => {
    const rows = [scanRow({ id: 1, content: 'buying guide', desc: 'guide' })];
    const page = scanList(rows, { ...BASE_QUERY, q: 'buy' }, new Map());
    expect(page.items.map((item) => item.id)).toEqual([1]);
  });
});

describe('DA-11-15 title-only snippet evidence', () => {
  it('returns the title as snippet with matches when only the title matches (record)', async () => {
    const items = [
      recordItem({ id: 1, title: 'gagal jantung saja', content: '', url: 'asset-key-1', type: 'image' }),
    ];
    const port = createFakeKeywordSearchPort(items);
    const page = await port.search(searchInput('gagal jantung'));
    expect(page.results).toHaveLength(1);
    const result = page.results[0];
    expect(result).toBeDefined();
    if (result === undefined || result.kind !== 'record') {
      throw new Error('expected a record result');
    }
    expect(result.snippet).toBe('gagal jantung saja');
    expect(result.snippetField).toBe('title');
    expect(result.snippetMatches).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 13 },
    ]);
  });

  it('returns the file basename as snippet when only the path matches (file)', async () => {
    const items: FakeSearchItem[] = [
      {
        kind: 'file',
        path: 'docs/gagal-jantung.md',
        content: 'catatan tanpa kata kunci',
        contentHash: 'h1',
        version: 1,
        updatedAt: 1794660000000,
      },
    ];
    const port = createFakeKeywordSearchPort(items);
    const page = await port.search(searchInput('gagal jantung'));
    expect(page.results).toHaveLength(1);
    const result = page.results[0];
    expect(result).toBeDefined();
    if (result === undefined || result.kind !== 'file') {
      throw new Error('expected a file result');
    }
    expect(result.snippet).toBe('gagal-jantung.md');
    expect(result.snippetField).toBe('title');
    expect(result.snippetMatches).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 13 },
    ]);
  });
});
