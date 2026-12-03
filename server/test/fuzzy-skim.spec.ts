// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Tests for the SkimMatcherV2 TypeScript port
// (services/search/skim.ts), the scoring choice for the Fase 2
// fuzzy endpoint (D.4).
//
// Parity goldens come from two sources, both read from the
// crate source (lotabout/fuzzy-matcher, src/skim.rs and
// src/util.rs), not from running the Rust binary (no Rust
// toolchain in this VM):
// - Hand traces of the matrix algorithm: exact scores and
//   indices for ("ab", "ab"), ("axbycz", "abc"), and
//   ("Hello, 世界", "H世"), traced step by step from skim.rs.
// - The crate's own test module: match/no-match decisions,
//   match positions, case options, and the assert_order
//   quality orderings, which pin relative scores.
// A port bug that changes any score or order fails here.

import { describe, expect, it } from 'vitest';
import {
  skimFuzzyIndices,
  skimFuzzyMatch,
  type SkimCase,
} from '../src/services/search/skim.js';

function assertOrder(pattern: string, choices: readonly string[], skimCase: SkimCase): void {
  const scored = choices
    .map((choice) => ({ choice, score: skimFuzzyMatch(choice, pattern, skimCase) }))
    .filter((entry) => entry.score !== null);
  scored.sort((a, b) => (b.score as number) - (a.score as number));
  expect(scored.map((entry) => entry.choice)).toEqual([...choices]);
}

describe('skim match or not', () => {
  it('matches the crate test_match_or_not decisions', () => {
    expect(skimFuzzyMatch('', '')).toBe(0);
    expect(skimFuzzyMatch('abcdefaghi', '')).toBe(0);
    expect(skimFuzzyMatch('', 'a')).toBeNull();
    expect(skimFuzzyMatch('abcdefaghi', '中')).toBeNull();
    expect(skimFuzzyMatch('abc', 'abx')).toBeNull();
    expect(skimFuzzyMatch('axbycz', 'abc')).not.toBeNull();
    expect(skimFuzzyMatch('axbycz', 'xyz')).not.toBeNull();
  });

  it('returns the crate positions for the documented examples', () => {
    expect(skimFuzzyIndices('axbycz', 'abc')?.indices).toEqual([0, 2, 4]);
    expect(skimFuzzyIndices('axbycz', 'xyz')?.indices).toEqual([1, 3, 5]);
    expect(skimFuzzyIndices('Hello, 世界', 'H世')?.indices).toEqual([0, 7]);
  });

  it('returns an empty match for an empty pattern', () => {
    expect(skimFuzzyIndices('abcdefaghi', '')).toEqual({ score: 0, indices: [] });
    expect(skimFuzzyIndices('', '')).toEqual({ score: 0, indices: [] });
  });
});

describe('skim exact scores (hand-traced from skim.rs)', () => {
  it('scores ("ab", "ab") as 51 at [0, 1]', () => {
    expect(skimFuzzyIndices('ab', 'ab')).toEqual({ score: 51, indices: [0, 1] });
  });

  it('scores ("axbycz", "abc") as 55 at [0, 2, 4]', () => {
    expect(skimFuzzyIndices('axbycz', 'abc')).toEqual({ score: 55, indices: [0, 2, 4] });
  });

  it('scores ("Hello, 世界", "H世") as 46 at [0, 7]', () => {
    expect(skimFuzzyIndices('Hello, 世界', 'H世')).toEqual({ score: 46, indices: [0, 7] });
  });
});

describe('skim case options', () => {
  it('ignore_case folds ASCII case both ways', () => {
    expect(skimFuzzyMatch('aBc', 'abc', 'ignore')).not.toBeNull();
    expect(skimFuzzyMatch('aBc', 'aBc', 'ignore')).not.toBeNull();
    expect(skimFuzzyMatch('aBc', 'aBC', 'ignore')).not.toBeNull();
  });

  it('respect_case requires exact case', () => {
    expect(skimFuzzyMatch('aBc', 'abc', 'respect')).toBeNull();
    expect(skimFuzzyMatch('aBc', 'aBc', 'respect')).not.toBeNull();
    expect(skimFuzzyMatch('aBc', 'aBC', 'respect')).toBeNull();
  });

  it('smart_case (the default) is sensitive exactly when the pattern has ASCII upper case', () => {
    expect(skimFuzzyMatch('aBc', 'abc')).not.toBeNull();
    expect(skimFuzzyMatch('aBc', 'aBc')).not.toBeNull();
    expect(skimFuzzyMatch('aBc', 'aBC')).toBeNull();
  });

  it('does not fold non-ASCII case', () => {
    expect(skimFuzzyMatch('ä', 'Ä')).toBeNull();
    expect(skimFuzzyMatch('Ä', 'ä')).toBeNull();
  });
});

describe('skim quality orderings (crate assert_order, ignore_case)', () => {
  it('orders initials, prefixes, and shorter matches as the crate does', () => {
    assertOrder('ab', ['ab', 'aoo_boo', 'acb'], 'ignore');
    assertOrder('CC', ['CamelCase', 'camelCase', 'camelcase'], 'ignore');
    assertOrder('cC', ['camelCase', 'CamelCase', 'camelcase'], 'ignore');
    assertOrder('cc', ['camel case', 'camelCase', 'CamelCase', 'camelcase', 'camel ace'], 'ignore');
    assertOrder('Da.Te', ['Data.Text', 'Data.Text.Lazy', 'Data.Aeson.Encoding.text'], 'ignore');
    assertOrder('is', ['isIEEE', 'inSuf'], 'ignore');
    assertOrder('ma', ['map', 'many', 'maximum'], 'ignore');
    assertOrder('print', ['printf', 'sprintf'], 'ignore');
    assertOrder('ast', ['ast', 'AST', 'INT_FAST16_MAX'], 'ignore');
    assertOrder('Int', ['int', 'INT', 'PRINT'], 'ignore');
  });
});

describe('skim quality orderings (crate assert_order, smart default)', () => {
  it('orders initials, prefixes, and shorter matches as the crate does', () => {
    assertOrder('ab', ['ab', 'aoo_boo', 'acb'], 'smart');
    assertOrder('cc', ['camel case', 'camelCase', 'CamelCase', 'camelcase', 'camel ace'], 'smart');
    assertOrder('Da.Te', ['Data.Text', 'Data.Text.Lazy', 'Data.Aeson.Encoding.Text'], 'smart');
    assertOrder('is', ['isIEEE', 'inSuf'], 'smart');
    assertOrder('ma', ['map', 'many', 'maximum'], 'smart');
    assertOrder('print', ['printf', 'sprintf'], 'smart');
    assertOrder('ast', ['ast', 'AST', 'INT_FAST16_MAX'], 'smart');
    assertOrder('int', ['int', 'INT', 'PRINT'], 'smart');
  });
});
