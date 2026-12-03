// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Tests for the shared fuzzy scorer (G-F2-4): the SkimMatcherV2
// TypeScript port and the desktop-semantics scorer used by the
// endpoint and by internal RAG.
//
// The matcher cases are ported from the reference test suite in
// fuzzy-matcher 0.3.7 src/skim.rs (test_match_or_not,
// test_match_quality, test_case_option_v2,
// test_matcher_quality_v2, test_reuse_should_not_affect_indices).
// They are genuine parity evidence: the expected indices,
// orderings, and case-mode outcomes come from the Rust crate,
// not from this port. The scorer cases pin the desktop
// search_item semantics from src-tauri/src/fuzzy_search.rs and
// the desain-record-search 9.3 response shape.

import { describe, expect, it } from 'vitest';
import { SkimMatcherV2 } from '../src/services/fuzzy/skim-matcher.js';
import {
  scoreChunksForRetrieval,
  scoreFuzzyItems,
  type FuzzyScorableItem,
} from '../src/services/fuzzy/scorer.js';

// Mirror of the reference util::assert_order: filter by a match,
// sort by score descending (stable), expect the listed order.
function assertOrder(
  matcher: SkimMatcherV2,
  pattern: string,
  choices: readonly string[],
): void {
  const scored = choices
    .map((choice) => ({ choice, score: matcher.fuzzyMatch(choice, pattern) }))
    .filter((entry): entry is { choice: string; score: number } => entry.score !== null);
  scored.sort((a, b) => b.score - a.score);
  expect(scored.map((entry) => entry.choice)).toEqual([...choices]);
}

describe('SkimMatcherV2 port (reference test_match_or_not)', () => {
  const matcher = new SkimMatcherV2();

  it('matches the reference match/no-match cases', () => {
    expect(matcher.fuzzyMatch('', '')).toBe(0);
    expect(matcher.fuzzyMatch('abcdefaghi', '')).toBe(0);
    expect(matcher.fuzzyMatch('', 'a')).toBeNull();
    expect(matcher.fuzzyMatch('abcdefaghi', '中')).toBeNull();
    expect(matcher.fuzzyMatch('abc', 'abx')).toBeNull();
    expect(matcher.fuzzyMatch('axbycz', 'abc')).not.toBeNull();
    expect(matcher.fuzzyMatch('axbycz', 'xyz')).not.toBeNull();
  });

  it('returns the reference matched indices', () => {
    expect(matcher.fuzzyIndices('axbycz', 'abc')?.indices).toEqual([0, 2, 4]);
    expect(matcher.fuzzyIndices('axbycz', 'xyz')?.indices).toEqual([1, 3, 5]);
    expect(matcher.fuzzyIndices('Hello, 世界', 'H世')?.indices).toEqual([0, 7]);
  });
});

describe('SkimMatcherV2 port (reference test_match_quality, ignore case)', () => {
  const matcher = new SkimMatcherV2('ignore');

  it('orders initials, prefixes, and shorter matches as the reference', () => {
    assertOrder(matcher, 'ab', ['ab', 'aoo_boo', 'acb']);
    assertOrder(matcher, 'CC', ['CamelCase', 'camelCase', 'camelcase']);
    assertOrder(matcher, 'cC', ['camelCase', 'CamelCase', 'camelcase']);
    assertOrder(matcher, 'cc', ['camel case', 'camelCase', 'CamelCase', 'camelcase', 'camel ace']);
    assertOrder(matcher, 'Da.Te', ['Data.Text', 'Data.Text.Lazy', 'Data.Aeson.Encoding.text']);
    assertOrder(matcher, 'is', ['isIEEE', 'inSuf']);
    assertOrder(matcher, 'ma', ['map', 'many', 'maximum']);
    assertOrder(matcher, 'print', ['printf', 'sprintf']);
    assertOrder(matcher, 'ast', ['ast', 'AST', 'INT_FAST16_MAX']);
    assertOrder(matcher, 'Int', ['int', 'INT', 'PRINT']);
  });
});

describe('SkimMatcherV2 port (reference test_case_option_v2)', () => {
  it('ignore case matches every case variant', () => {
    const matcher = new SkimMatcherV2('ignore');
    expect(matcher.fuzzyMatch('aBc', 'abc')).not.toBeNull();
    expect(matcher.fuzzyMatch('aBc', 'aBc')).not.toBeNull();
    expect(matcher.fuzzyMatch('aBc', 'aBC')).not.toBeNull();
  });

  it('respect case matches only the exact case', () => {
    const matcher = new SkimMatcherV2('respect');
    expect(matcher.fuzzyMatch('aBc', 'abc')).toBeNull();
    expect(matcher.fuzzyMatch('aBc', 'aBc')).not.toBeNull();
    expect(matcher.fuzzyMatch('aBc', 'aBC')).toBeNull();
  });

  it('smart case (the default) is case-insensitive for lowercase patterns only', () => {
    const matcher = new SkimMatcherV2();
    expect(matcher.fuzzyMatch('aBc', 'abc')).not.toBeNull();
    expect(matcher.fuzzyMatch('aBc', 'aBc')).not.toBeNull();
    expect(matcher.fuzzyMatch('aBc', 'aBC')).toBeNull();
  });
});

describe('SkimMatcherV2 port (reference test_matcher_quality_v2, smart case default)', () => {
  const matcher = new SkimMatcherV2();

  it('orders matches as the reference', () => {
    assertOrder(matcher, 'ab', ['ab', 'aoo_boo', 'acb']);
    assertOrder(matcher, 'cc', ['camel case', 'camelCase', 'CamelCase', 'camelcase', 'camel ace']);
    assertOrder(matcher, 'Da.Te', ['Data.Text', 'Data.Text.Lazy', 'Data.Aeson.Encoding.Text']);
    assertOrder(matcher, 'is', ['isIEEE', 'inSuf']);
    assertOrder(matcher, 'ma', ['map', 'many', 'maximum']);
    assertOrder(matcher, 'print', ['printf', 'sprintf']);
    assertOrder(matcher, 'ast', ['ast', 'AST', 'INT_FAST16_MAX']);
    assertOrder(matcher, 'int', ['int', 'INT', 'PRINT']);
  });
});

describe('SkimMatcherV2 port (reference test_reuse_should_not_affect_indices)', () => {
  it('returns exactly three indices for every match of "139" over 0..10000', () => {
    const matcher = new SkimMatcherV2();
    const pattern = '139';
    for (let num = 0; num < 10000; num += 1) {
      const choice = String(num);
      const hit = matcher.fuzzyIndices(choice, pattern);
      if (hit !== null) {
        expect(hit.indices).toHaveLength(3);
      }
    }
  });
});

describe('scoreFuzzyItems (desktop search_item semantics, desain 9.3 shape)', () => {
  const items: FuzzyScorableItem[] = [
    {
      id: 'record:42',
      keys: { title: 'Catatan gagal jantung', body: 'tanda gagal jantung kanan' },
    },
    { id: 'record:43', keys: { title: 'Daftar obat', body: 'furosemid' } },
  ];

  it('scores the desain 9.3 example: the matching record first, the other dropped', () => {
    const response = scoreFuzzyItems({
      query: 'ggl jnt',
      items,
      keys: ['title', 'body'],
      threshold: 0,
      limit: 20,
    });
    expect(response.query).toBe('ggl jnt');
    expect(response.degraded).toBe(false);
    expect(response.results).toHaveLength(1);
    const first = response.results[0];
    expect(first?.id).toBe('record:42');
    expect(first?.score).toBeGreaterThan(0);
    expect(first?.ranges.length).toBeGreaterThan(0);
    expect(first?.ranges.some((range) => range.key === 'title')).toBe(true);
  });

  it('returns no results for an empty query', () => {
    const response = scoreFuzzyItems({ query: '', items, keys: ['title'] });
    expect(response.results).toEqual([]);
  });

  it('compares the threshold against the normalized score, boundary included', () => {
    const base = scoreFuzzyItems({ query: 'ggl jnt', items, keys: ['title', 'body'] });
    expect(base.results).toHaveLength(1);
    const raw = base.results[0]?.score as number;
    const normalized = Math.abs(raw) / Array.from('ggl jnt').length;
    const above = scoreFuzzyItems({
      query: 'ggl jnt',
      items,
      keys: ['title', 'body'],
      threshold: normalized + 1,
    });
    expect(above.results).toEqual([]);
    const atBoundary = scoreFuzzyItems({
      query: 'ggl jnt',
      items,
      keys: ['title', 'body'],
      threshold: normalized,
    });
    expect(atBoundary.results).toHaveLength(1);
  });

  it('takes the best raw score across keys and reports ranges for every passing key', () => {
    const response = scoreFuzzyItems({
      query: 'gagal',
      items: [
        {
          id: 'a',
          keys: { title: 'gagal', body: 'xx gagal yy' },
        },
      ],
      keys: ['title', 'body'],
    });
    expect(response.results).toHaveLength(1);
    const first = response.results[0];
    expect(first?.ranges.map((range) => range.key).sort()).toEqual(['body', 'title']);
    const titleRange = first?.ranges.find((range) => range.key === 'title');
    expect(titleRange).toEqual({ key: 'title', start: 0, end: 5 });
  });

  it('treats a missing key as an empty string, not an error', () => {
    const response = scoreFuzzyItems({
      query: 'gagal',
      items: [{ id: 'a', keys: { title: 'gagal jantung' } }],
      keys: ['title', 'body'],
    });
    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.id).toBe('a');
  });

  it('keeps input order for tied scores and applies the limit after sorting', () => {
    const tied: FuzzyScorableItem[] = [
      { id: 'first', keys: { title: 'gagal' } },
      { id: 'second', keys: { title: 'gagal' } },
      { id: 'third', keys: { title: 'gagal' } },
    ];
    const all = scoreFuzzyItems({ query: 'gagal', items: tied, keys: ['title'] });
    expect(all.results.map((result) => result.id)).toEqual(['first', 'second', 'third']);
    const limited = scoreFuzzyItems({ query: 'gagal', items: tied, keys: ['title'], limit: 1 });
    expect(limited.results.map((result) => result.id)).toEqual(['first']);
  });

  it('merges consecutive matched characters into one [start, end) span', () => {
    const response = scoreFuzzyItems({
      query: 'abc',
      items: [{ id: 'a', keys: { title: 'axbycz' } }],
      keys: ['title'],
    });
    expect(response.results[0]?.ranges).toEqual([
      { key: 'title', start: 0, end: 1 },
      { key: 'title', start: 2, end: 3 },
      { key: 'title', start: 4, end: 5 },
    ]);
    const merged = scoreFuzzyItems({
      query: 'gagal',
      items: [{ id: 'a', keys: { title: 'gagal jantung' } }],
      keys: ['title'],
    });
    expect(merged.results[0]?.ranges).toEqual([{ key: 'title', start: 0, end: 5 }]);
  });

  it('reports character offsets, not UTF-16 code unit offsets', () => {
    const response = scoreFuzzyItems({
      query: 'abc',
      items: [{ id: 'a', keys: { title: '😀abc' } }],
      keys: ['title'],
    });
    // The emoji is one character but two UTF-16 code units, so the
    // match starts at character offset 1, not code unit offset 2.
    expect(response.results[0]?.ranges).toEqual([{ key: 'title', start: 1, end: 4 }]);
  });

  it('does not mutate the input items', () => {
    const snapshot = JSON.stringify(items);
    scoreFuzzyItems({ query: 'ggl jnt', items, keys: ['title', 'body'] });
    expect(JSON.stringify(items)).toBe(snapshot);
  });
});

describe('scoreChunksForRetrieval (internal RAG use, no HTTP)', () => {
  it('scores chunks on their text key and returns ranges into that text', () => {
    const response = scoreChunksForRetrieval({
      query: 'gagal jantung',
      chunks: [
        { id: 'chunk:1', text: 'tatalaksana gagal jantung akut' },
        { id: 'chunk:2', text: 'daftar obat harian' },
      ],
    });
    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.id).toBe('chunk:1');
    expect(response.results[0]?.ranges[0]?.key).toBe('text');
    expect(response.degraded).toBe(false);
  });

  it('trims the query before scoring', () => {
    const response = scoreChunksForRetrieval({
      query: '  gagal  ',
      chunks: [{ id: 'chunk:1', text: 'gagal jantung' }],
    });
    expect(response.query).toBe('gagal');
    expect(response.results).toHaveLength(1);
  });
});
