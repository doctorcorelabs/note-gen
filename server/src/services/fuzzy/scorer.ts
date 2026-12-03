// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Shared server-side fuzzy scoring (G-F2-4, desain-record-search
// section 9, D-09): ONE implementation used by the POST
// /api/search/fuzzy endpoint AND by the internal RAG engine
// without HTTP. This module is pure: no Fastify, no database, no
// disk, no clock. The route handler and any server-side retrieval
// code import it directly.
//
// Semantics (mirroring src-tauri/src/fuzzy_search.rs, which uses
// SkimMatcherV2::default()):
// - Score: the raw SkimMatcherV2 score, best across the requested
//   keys of an item. The scale is the Skim scale; clients must not
//   interpret it across versions (desain 9.3).
// - Threshold: compared against the NORMALIZED score,
//   |score| / max(1, pattern character count), exactly as on
//   desktop. Default 0 (every match is returned).
// - Items with no key passing the threshold are dropped. An item
//   whose only matches score below the best-score floor keeps
//   score 0 (the desktop best_score starts at 0 and only rises).
// - Results sort by score descending; ties keep input order
//   (stable sort, matching Rust sort_by_key).
// - Ranges: matched character indices merged into [start, end)
//   spans per key, following the desain 9.3 response example.
//   Offsets are Unicode scalar (character) positions, matching
//   desktop fuzzy_indices, NOT UTF-16 code units and NOT bytes.
//   This is the one deliberate adaptation from the desktop shape:
//   desktop returns one [idx, idx] pair per matched character;
//   the endpoint merges consecutive characters into spans.
// - A key an item does not carry scores as an empty string
//   (desain 9.3); an empty string never matches a non-empty query,
//   so the observable result is the same as skipping the key.
// - An empty query returns no results (desktop behavior). Callers
//   pass the already-trimmed query; the endpoint handler trims,
//   exactly like the keyword route.
//
// The scoring choice (D.4) is a faithful TypeScript port of
// SkimMatcherV2 (fuzzy-matcher 0.3.7), not a different library:
// the port lives in ./skim-matcher.ts and is verified against the
// reference test suite cases in test/fuzzy-scorer.spec.ts.

import { SkimMatcherV2 } from './skim-matcher.js';

export interface FuzzyScorableItem {
  id: string;
  keys: Record<string, string>;
}

export interface FuzzyScoreRequest {
  query: string;
  items: readonly FuzzyScorableItem[];
  keys: readonly string[];
  threshold?: number;
  limit?: number;
}

export interface FuzzyScoreRange {
  key: string;
  start: number;
  end: number;
}

export interface FuzzyScoreResult {
  id: string;
  score: number;
  ranges: FuzzyScoreRange[];
}

export interface FuzzyScoreResponse {
  query: string;
  results: FuzzyScoreResult[];
  degraded: false;
}

const DEFAULT_THRESHOLD = 0;
const DEFAULT_LIMIT = 50;

// Merge ascending matched character indices into [start, end)
// spans: consecutive indices become one span.
function mergeIndicesToRanges(key: string, indices: readonly number[]): FuzzyScoreRange[] {
  const ranges: FuzzyScoreRange[] = [];
  let start: number | null = null;
  let prev: number | null = null;
  for (const idx of indices) {
    if (start === null || prev === null) {
      start = idx;
      prev = idx;
      continue;
    }
    if (idx === prev + 1) {
      prev = idx;
      continue;
    }
    ranges.push({ key, start, end: prev + 1 });
    start = idx;
    prev = idx;
  }
  if (start !== null && prev !== null) {
    ranges.push({ key, start, end: prev + 1 });
  }
  return ranges;
}

export function scoreFuzzyItems(request: FuzzyScoreRequest): FuzzyScoreResponse {
  const query = request.query;
  if (query === '') {
    return { query, results: [], degraded: false };
  }
  const threshold = request.threshold ?? DEFAULT_THRESHOLD;
  const limit = request.limit ?? DEFAULT_LIMIT;
  const patternLength = Math.max(1, Array.from(query).length);
  const matcher = new SkimMatcherV2();

  const scored: Array<{ result: FuzzyScoreResult; index: number }> = [];
  request.items.forEach((item, index) => {
    let bestScore = 0;
    const ranges: FuzzyScoreRange[] = [];
    let hasMatch = false;
    for (const key of request.keys) {
      const text = item.keys[key] ?? '';
      const hit = matcher.fuzzyIndices(text, query);
      if (hit === null) {
        continue;
      }
      const normalizedScore = Math.abs(hit.score) / patternLength;
      if (normalizedScore < threshold) {
        continue;
      }
      hasMatch = true;
      if (hit.score > bestScore) {
        bestScore = hit.score;
      }
      ranges.push(...mergeIndicesToRanges(key, hit.indices));
    }
    if (!hasMatch) {
      return;
    }
    scored.push({ result: { id: item.id, score: bestScore, ranges }, index });
  });

  scored.sort((a, b) => {
    if (a.result.score !== b.result.score) {
      return b.result.score - a.result.score;
    }
    return a.index - b.index;
  });

  return {
    query,
    results: scored.slice(0, limit).map((entry) => entry.result),
    degraded: false,
  };
}

// Retrieval-facing entry point: the server-side RAG engine calls
// this directly, without HTTP and without the route layer. Chunks
// are scored on their single `text` key; the returned ranges carry
// character offsets into that text, which the retrieval engine
// uses to cut context windows around matches (the same job the
// desktop rag.ts did with match.indices). No retrieval engine
// exists in trunk yet (only the frontend rag.ts, which reaches the
// scorer through the invoke route to the endpoint); when the
// server-side retrieval service lands, it imports this function.
export interface RetrievalChunk {
  id: string;
  text: string;
}

export function scoreChunksForRetrieval(input: {
  query: string;
  chunks: readonly RetrievalChunk[];
  threshold?: number;
  limit?: number;
}): FuzzyScoreResponse {
  const query = input.query.trim();
  return scoreFuzzyItems({
    query,
    items: input.chunks.map((chunk) => ({ id: chunk.id, keys: { text: chunk.text } })),
    keys: ['text'],
    threshold: input.threshold,
    limit: input.limit,
  });
}
