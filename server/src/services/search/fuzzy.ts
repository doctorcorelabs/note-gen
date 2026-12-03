// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Shared fuzzy scoring module (Fase 2, G-F2-4; D-09/F1-35).
// One implementation, used by the POST /api/search/fuzzy
// endpoint AND by the internal RAG engine directly (no HTTP).
// fuzzy_search_parallel is only a router/adapter alias over the
// same handler, never a second code path.
//
// Scoring choice (D.4): a TypeScript port of SkimMatcherV2
// (./skim.ts), the matcher the desktop fuzzy_search command
// uses. Scores are the port's raw skim scores; clients must not
// interpret the scale across versions (desain-record-search
// section 9.3). The threshold compares the NORMALIZED score,
// exactly as the desktop does: |score| / pattern length in
// characters (minimum 1); a key whose normalized score is below
// the threshold contributes nothing. The item score is the best
// raw score across its keys; ranges are collected from every
// key that passes the threshold, in the caller's key order.
//
// Ranges follow the desktop shape: one range per maximal run of
// consecutive matched character indices, with inclusive ends
// (a single matched character is [idx, idx], as on desktop).
// Offsets are Unicode code-point indices into the key string,
// the same units the skim port returns.
//
// The module is pure: it reads no database, no disk, and no
// clock, and it never throws for well-formed input. An empty
// query matches nothing. Results are sorted by score
// descending; ties keep input order (the desktop sort is
// stable, and so is this one).

import { skimFuzzyIndices } from './skim.js';

export interface FuzzySearchItemInput {
  id: string;
  keys: Record<string, string>;
}

export interface FuzzySearchInput {
  query: string;
  items: readonly FuzzySearchItemInput[];
  keys: readonly string[];
  threshold?: number;
  limit?: number;
}

export interface FuzzyMatchRange {
  key: string;
  start: number;
  end: number;
}

export interface FuzzySearchResultItem {
  id: string;
  score: number;
  ranges: FuzzyMatchRange[];
}

export interface FuzzySearchOutput {
  query: string;
  results: FuzzySearchResultItem[];
  degraded: false;
}

export interface FuzzySearchPort {
  score(input: FuzzySearchInput): FuzzySearchOutput;
}

export const FUZZY_DEFAULT_THRESHOLD = 0;
export const FUZZY_DEFAULT_LIMIT = 50;

function mergeRanges(key: string, indices: readonly number[]): FuzzyMatchRange[] {
  const ranges: FuzzyMatchRange[] = [];
  let start = -1;
  let end = -1;
  for (const idx of indices) {
    if (start === -1) {
      start = idx;
      end = idx;
    } else if (idx === end + 1) {
      end = idx;
    } else {
      ranges.push({ key, start, end });
      start = idx;
      end = idx;
    }
  }
  if (start !== -1) {
    ranges.push({ key, start, end });
  }
  return ranges;
}

export function scoreFuzzySearch(input: FuzzySearchInput): FuzzySearchOutput {
  const query = input.query;
  const threshold = input.threshold ?? FUZZY_DEFAULT_THRESHOLD;
  const limit = input.limit ?? FUZZY_DEFAULT_LIMIT;
  if (query === '') {
    return { query, results: [], degraded: false };
  }
  const patternLength = Math.max(1, Array.from(query).length);
  const scored: Array<{ item: FuzzySearchResultItem; index: number }> = [];
  input.items.forEach((item, index) => {
    let bestScore: number | null = null;
    const ranges: FuzzyMatchRange[] = [];
    for (const key of input.keys) {
      const text = item.keys[key] ?? '';
      const found = skimFuzzyIndices(text, query);
      if (found === null) {
        continue;
      }
      const normalized = Math.abs(found.score) / patternLength;
      if (normalized < threshold) {
        continue;
      }
      if (bestScore === null || found.score > bestScore) {
        bestScore = found.score;
      }
      ranges.push(...mergeRanges(key, found.indices));
    }
    if (bestScore === null) {
      return;
    }
    scored.push({ item: { id: item.id, score: bestScore, ranges }, index });
  });
  scored.sort((a, b) => {
    if (a.item.score !== b.item.score) {
      return b.item.score - a.item.score;
    }
    return a.index - b.index;
  });
  return {
    query,
    results: scored.slice(0, limit).map((entry) => entry.item),
    degraded: false,
  };
}

export function createSkimFuzzySearchPort(): FuzzySearchPort {
  return {
    score(input: FuzzySearchInput): FuzzySearchOutput {
      return scoreFuzzySearch(input);
    },
  };
}
