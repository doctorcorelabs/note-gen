// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// TypeScript port of SkimMatcherV2 from the fuzzy-matcher crate
// (lotabout/fuzzy-matcher, src/skim.rs and src/util.rs, fetched
// 2 Dec 2026). The desktop fuzzy_search command
// (src-tauri/src/fuzzy_search.rs) scores with
// SkimMatcherV2::default(), so this module reproduces that
// matcher exactly: same default score config, same smart case
// rule, same dynamic-programming matrix, same backtrack, same
// char-index positions. Scores are i32 values; positions are
// Unicode code-point indices into the choice string, matching
// Rust char indices (Array.from iterates code points, the same
// units Rust chars() yields).
//
// Deliberate deviations from the crate, all documented:
// - No element_limit / simple_match path: the crate only takes
//   it when element_limit is set, and the default is 0, so the
//   full matrix always runs here.
// - No thread-local matrix cache: a fresh matrix is allocated
//   per call. The crate resets every cell it reads before use,
//   so fresh allocation cannot change any outcome.
// - No debug printing.
//
// Case rule (Smart, the crate default): matching is
// case-sensitive exactly when the pattern contains an ASCII
// upper-case letter; otherwise ASCII case is folded. The fold
// is ASCII-only (util.rs char_equal uses eq_ignore_ascii_case),
// so non-ASCII case never folds.

export const SKIM_NEG_INFINITY = -32768;

export const SKIM_SCORE_CONFIG = {
  scoreMatch: 16,
  gapStart: -3,
  gapExtension: -1,
  bonusFirstCharMultiplier: 2,
  bonusHead: 8,
  bonusBreak: 7,
  bonusCamel: 6,
  bonusConsecutive: 4,
  penaltyCaseMismatch: -2,
} as const;

export type SkimCase = 'smart' | 'ignore' | 'respect';

const enum CharType {
  Empty = 0,
  Upper = 1,
  Lower = 2,
  Number = 3,
  HardSep = 4,
  SoftSep = 5,
}

const enum CharRole {
  Head = 0,
  Tail = 1,
  Camel = 2,
  Break = 3,
}

function charTypeOf(ch: string): CharType {
  const code = ch.codePointAt(0) as number;
  if (code === 0) {
    return CharType.Empty;
  }
  if (
    code === 32 ||
    code === 47 ||
    code === 92 ||
    code === 124 ||
    code === 40 ||
    code === 41 ||
    code === 91 ||
    code === 93 ||
    code === 123 ||
    code === 125
  ) {
    return CharType.HardSep;
  }
  if (
    (code >= 33 && code <= 39) ||
    (code >= 42 && code <= 46) ||
    (code >= 58 && code <= 64) ||
    (code >= 94 && code <= 96) ||
    code === 126
  ) {
    return CharType.SoftSep;
  }
  if (code >= 48 && code <= 57) {
    return CharType.Number;
  }
  if (code >= 65 && code <= 90) {
    return CharType.Upper;
  }
  return CharType.Lower;
}

function charRoleOfType(prev: CharType, cur: CharType): CharRole {
  if (prev === CharType.Empty || prev === CharType.HardSep) {
    return CharRole.Head;
  }
  if (prev === CharType.SoftSep) {
    return CharRole.Break;
  }
  if (
    (prev === CharType.Lower && cur === CharType.Upper) ||
    (prev === CharType.Number && cur === CharType.Upper)
  ) {
    return CharRole.Camel;
  }
  return CharRole.Tail;
}

function inPlaceBonus(prevType: CharType, type: CharType): number {
  switch (charRoleOfType(prevType, type)) {
    case CharRole.Head:
      return SKIM_SCORE_CONFIG.bonusHead;
    case CharRole.Camel:
      return SKIM_SCORE_CONFIG.bonusCamel;
    case CharRole.Break:
      return SKIM_SCORE_CONFIG.bonusBreak;
    case CharRole.Tail:
      return 0;
  }
}

function asciiLower(ch: string): string {
  const code = ch.codePointAt(0) as number;
  if (code >= 65 && code <= 90) {
    return String.fromCodePoint(code + 32);
  }
  return ch;
}

// util.rs char_equal: exact equality when case-sensitive, ASCII
// case-insensitive equality otherwise.
export function skimCharEqual(a: string, b: string, caseSensitive: boolean): boolean {
  if (caseSensitive) {
    return a === b;
  }
  return asciiLower(a) === asciiLower(b);
}

// util.rs cheap_matches: greedy earliest in-order scan. Returns
// the first index at which each pattern character can match, or
// null when the pattern cannot match in order.
export function skimCheapMatches(
  choice: readonly string[],
  pattern: readonly string[],
  caseSensitive: boolean,
): number[] | null {
  const firstMatchIndices: number[] = [];
  let patternIdx = 0;
  for (let idx = 0; idx < choice.length; idx++) {
    if (patternIdx >= pattern.length) {
      break;
    }
    const p = pattern[patternIdx] as string;
    const c = choice[idx] as string;
    if (skimCharEqual(c, p, caseSensitive)) {
      firstMatchIndices.push(idx);
      patternIdx += 1;
    }
  }
  if (patternIdx < pattern.length) {
    return null;
  }
  return firstMatchIndices;
}

function calculateMatchScore(c: string, p: string, caseSensitive: boolean): number | null {
  if (!skimCharEqual(c, p, caseSensitive)) {
    return null;
  }
  let bonus = 0;
  if (!caseSensitive && p !== c) {
    bonus += SKIM_SCORE_CONFIG.penaltyCaseMismatch;
  }
  return Math.max(0, SKIM_SCORE_CONFIG.scoreMatch + bonus);
}

export interface SkimMatch {
  score: number;
  indices: number[];
}

interface Matrix {
  mScore: Int32Array;
  pScore: Int32Array;
  mMove: Uint8Array;
  pMove: Uint8Array;
  bonus: Int32Array;
  rows: number;
  cols: number;
}

const MOVE_SKIP = 0;
const MOVE_MATCH = 1;

function matrixIndex(matrix: Matrix, row: number, col: number): number {
  return row * matrix.cols + col;
}

function buildScoreMatrix(
  matrix: Matrix,
  choice: readonly string[],
  pattern: readonly string[],
  firstMatchIndices: readonly number[],
  caseSensitive: boolean,
): void {
  const { gapStart, gapExtension, bonusConsecutive, bonusFirstCharMultiplier } = SKIM_SCORE_CONFIG;
  const cols = matrix.cols;

  const inPlaceBonuses = new Int32Array(cols);
  let prevCh = '\0';
  for (let j = 0; j < choice.length; j++) {
    const cCh = choice[j] as string;
    inPlaceBonuses[j + 1] = inPlaceBonus(charTypeOf(prevCh), charTypeOf(cCh));
    prevCh = cCh;
  }
  if (inPlaceBonuses.length > 1) {
    inPlaceBonuses[1] = inPlaceBonuses[1] as number * bonusFirstCharMultiplier;
  }

  // Reset the cells the loops below read before writing, exactly
  // as the crate does (fresh allocation makes these no-ops, but
  // the port keeps them so the code stays line-faithful).
  matrix.mScore[matrixIndex(matrix, 0, 0)] = SKIM_NEG_INFINITY;
  matrix.pScore[matrixIndex(matrix, 0, 0)] = SKIM_NEG_INFINITY;
  matrix.mMove[matrixIndex(matrix, 0, 0)] = MOVE_SKIP;
  matrix.pMove[matrixIndex(matrix, 0, 0)] = MOVE_SKIP;
  matrix.bonus[matrixIndex(matrix, 0, 0)] = 0;
  for (let i = 1; i < matrix.rows; i++) {
    const col = firstMatchIndices[i - 1] as number;
    const at = matrixIndex(matrix, i, col);
    matrix.mScore[at] = SKIM_NEG_INFINITY;
    matrix.pScore[at] = SKIM_NEG_INFINITY;
    matrix.mMove[at] = MOVE_SKIP;
    matrix.pMove[at] = MOVE_SKIP;
    matrix.bonus[at] = 0;
  }
  for (let j = 0; j < cols; j++) {
    const at = matrixIndex(matrix, 0, j);
    matrix.mScore[at] = SKIM_NEG_INFINITY;
    matrix.pScore[at] = gapExtension;
    matrix.mMove[at] = MOVE_SKIP;
    matrix.pMove[at] = MOVE_SKIP;
    matrix.bonus[at] = 0;
  }

  for (let i = 0; i < pattern.length; i++) {
    const pCh = pattern[i] as string;
    const row = i + 1;
    const rowPrev = i;
    const toSkip = firstMatchIndices[i] as number;
    for (let j = 0; j < choice.length - toSkip; j++) {
      const cCh = choice[toSkip + j] as string;
      const col = toSkip + j + 1;
      const colPrev = toSkip + j;
      const idxCur = matrixIndex(matrix, row, col);
      const idxLast = matrixIndex(matrix, row, colPrev);
      const idxPrev = matrixIndex(matrix, rowPrev, colPrev);

      const curMatchScore = calculateMatchScore(cCh, pCh, caseSensitive);
      if (curMatchScore !== null) {
        const prevMatchScore = matrix.mScore[idxPrev] as number;
        const prevSkipScore = matrix.pScore[idxPrev] as number;
        const prevMatchBonus = matrix.bonus[idxLast] as number;
        const inPlace = inPlaceBonuses[col] as number;
        const consecutiveBonus = Math.max(
          prevMatchBonus,
          Math.max(inPlace, bonusConsecutive),
        );
        matrix.bonus[idxLast] = consecutiveBonus;
        const scoreMatch = prevMatchScore + consecutiveBonus;
        const scoreSkip = prevSkipScore + inPlace;
        if (scoreMatch >= scoreSkip) {
          matrix.mScore[idxCur] = scoreMatch + curMatchScore;
          matrix.mMove[idxCur] = MOVE_MATCH;
        } else {
          matrix.mScore[idxCur] = scoreSkip + curMatchScore;
          matrix.mMove[idxCur] = MOVE_SKIP;
        }
      } else {
        matrix.mScore[idxCur] = SKIM_NEG_INFINITY;
        matrix.mMove[idxCur] = MOVE_SKIP;
        matrix.bonus[idxCur] = 0;
      }

      const prevMatchScore = gapStart + gapExtension + (matrix.mScore[idxLast] as number);
      const prevSkipScore = gapExtension + (matrix.pScore[idxLast] as number);
      if (prevMatchScore >= prevSkipScore) {
        matrix.pScore[idxCur] = prevMatchScore;
        matrix.pMove[idxCur] = MOVE_MATCH;
      } else {
        matrix.pScore[idxCur] = prevSkipScore;
        matrix.pMove[idxCur] = MOVE_SKIP;
      }
    }
  }
}

function containsAsciiUpper(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) as number;
    if (code >= 65 && code <= 90) {
      return true;
    }
  }
  return false;
}

// SkimMatcherV2::fuzzy with positions. Returns null when the
// pattern cannot match the choice in order. An empty pattern
// matches with score 0 and no positions, as in the crate.
export function skimFuzzyIndices(choice: string, pattern: string, skimCase: SkimCase = 'smart'): SkimMatch | null {
  if (pattern === '') {
    return { score: 0, indices: [] };
  }
  const caseSensitive =
    skimCase === 'respect' ? true : skimCase === 'ignore' ? false : containsAsciiUpper(pattern);
  const choiceChars = Array.from(choice);
  const patternChars = Array.from(pattern);
  const firstMatchIndices = skimCheapMatches(choiceChars, patternChars, caseSensitive);
  if (firstMatchIndices === null) {
    return null;
  }
  const cols = choiceChars.length + 1;
  const rows = patternChars.length + 1;
  const matrix: Matrix = {
    mScore: new Int32Array(rows * cols).fill(SKIM_NEG_INFINITY),
    pScore: new Int32Array(rows * cols).fill(SKIM_NEG_INFINITY),
    mMove: new Uint8Array(rows * cols),
    pMove: new Uint8Array(rows * cols),
    bonus: new Int32Array(rows * cols),
    rows,
    cols,
  };
  buildScoreMatrix(matrix, choiceChars, patternChars, firstMatchIndices, caseSensitive);

  const lastRow = patternChars.length;
  const firstColOfLastRow = firstMatchIndices[firstMatchIndices.length - 1] as number;
  // Rust Iterator::max_by_key returns the LAST maximum on ties.
  let patIdx = firstColOfLastRow;
  let bestScore = matrix.mScore[matrixIndex(matrix, lastRow, firstColOfLastRow)] as number;
  for (let col = firstColOfLastRow + 1; col < cols; col++) {
    const score = matrix.mScore[matrixIndex(matrix, lastRow, col)] as number;
    if (score >= bestScore) {
      bestScore = score;
      patIdx = col;
    }
  }

  const positions: number[] = [];
  let i = rows - 1;
  let j = patIdx;
  let trackM = true;
  let currentMove = MOVE_MATCH;
  const firstColFirstRow = firstMatchIndices[0] as number;
  while (i > 0 && j > firstColFirstRow) {
    if (currentMove === MOVE_MATCH) {
      positions.push(j - 1);
    }
    const cell = matrixIndex(matrix, i, j);
    currentMove = trackM ? (matrix.mMove[cell] as number) : (matrix.pMove[cell] as number);
    if (trackM) {
      i -= 1;
    }
    j -= 1;
    trackM = currentMove === MOVE_MATCH;
  }
  positions.reverse();
  return { score: bestScore, indices: positions };
}

// Score only, no positions (fuzzy_match in the crate).
export function skimFuzzyMatch(choice: string, pattern: string, skimCase: SkimCase = 'smart'): number | null {
  const found = skimFuzzyIndices(choice, pattern, skimCase);
  return found === null ? null : found.score;
}
