// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// TypeScript port of SkimMatcherV2 from the fuzzy-matcher Rust crate
// version 0.3.7 (the exact version pinned by src-tauri/Cargo.lock),
// file src/skim.rs. Only the V2 matrix path is ported: the desktop
// command uses SkimMatcherV2::default(), whose element_limit is 0,
// so the simple_match fallback in the crate is unreachable and is
// NOT ported. Thread-local caches in the crate are a Rust
// performance detail; this port allocates a fresh matrix per call
// and is a pure function of its inputs.
//
// Fidelity rules followed line by line from the reference:
// - Default score config: score_match 16, gap_start -3,
//   gap_extension -1, bonus_first_char_multiplier 2,
//   bonus_head 8, bonus_break 7, bonus_camel 6,
//   bonus_consecutive 4, penalty_case_mismatch -2.
// - Default case mode is Smart: case-sensitive exactly when the
//   pattern contains an ASCII uppercase letter.
// - char_equal folds ASCII case only (Rust eq_ignore_ascii_case):
//   non-ASCII letters never fold.
// - CharType/CharRole classification is ASCII-only; any other
//   character classifies as Lower.
// - Matrix cells use NEG_INFINITY -32768 (i16::MIN), the M update
//   prefers Match on ties (>=), the P update prefers Match on ties
//   (>=), and the last-row maximum keeps the LAST maximum on ties
//   (Rust Iterator::max_by_key).
// - Indices are Unicode scalar (character) positions, matching
//   Rust chars(), not UTF-16 code units and not bytes.
// - The backtrack follows m_move/p_move exactly as in the
//   reference, including the shared bonus cell mutation.
//
// The port was verified against the reference test suite cases
// (see test/fuzzy-scorer.spec.ts): match/no-match cases, exact
// matched indices, ordering assertions, and the three case modes.

export type SkimCaseMode = 'smart' | 'ignore' | 'respect';

const NEG_INFINITY = -32768;

const SCORE_MATCH = 16;
const GAP_START = -3;
const GAP_EXTENSION = -1;
const BONUS_FIRST_CHAR_MULTIPLIER = 2;
const BONUS_HEAD = 8;
const BONUS_BREAK = 7;
const BONUS_CAMEL = 6;
const BONUS_CONSECUTIVE = 4;
const PENALTY_CASE_MISMATCH = -2;

type Movement = 'match' | 'skip';

interface MatrixCell {
  mMove: Movement;
  mScore: number;
  pMove: Movement;
  pScore: number;
  // Present in the reference struct but never read on the V2 path;
  // kept so the cell shape mirrors the reference.
  matched: boolean;
  bonus: number;
}

function defaultCell(): MatrixCell {
  return {
    mMove: 'skip',
    mScore: NEG_INFINITY,
    pMove: 'skip',
    pScore: NEG_INFINITY,
    matched: false,
    bonus: 0,
  };
}

function resetCell(cell: MatrixCell): void {
  cell.mMove = 'skip';
  cell.mScore = NEG_INFINITY;
  cell.pMove = 'skip';
  cell.pScore = NEG_INFINITY;
  cell.matched = false;
  cell.bonus = 0;
}

type CharType = 'empty' | 'upper' | 'lower' | 'number' | 'hardSep' | 'softSep';

function charTypeOf(ch: string): CharType {
  if (ch === '\0') {
    return 'empty';
  }
  if (
    ch === ' ' ||
    ch === '/' ||
    ch === '\\' ||
    ch === '|' ||
    ch === '(' ||
    ch === ')' ||
    ch === '[' ||
    ch === ']' ||
    ch === '{' ||
    ch === '}'
  ) {
    return 'hardSep';
  }
  const code = ch.charCodeAt(0);
  if (
    (code >= 0x21 && code <= 0x27) ||
    (code >= 0x2a && code <= 0x2e) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5e && code <= 0x60) ||
    code === 0x7e
  ) {
    return 'softSep';
  }
  if (code >= 0x30 && code <= 0x39) {
    return 'number';
  }
  if (code >= 0x41 && code <= 0x5a) {
    return 'upper';
  }
  return 'lower';
}

type CharRole = 'head' | 'tail' | 'camel' | 'break';

function charRoleOfType(prev: CharType, cur: CharType): CharRole {
  if (prev === 'empty' || prev === 'hardSep') {
    return 'head';
  }
  if (prev === 'softSep') {
    return 'break';
  }
  if ((prev === 'lower' && cur === 'upper') || (prev === 'number' && cur === 'upper')) {
    return 'camel';
  }
  return 'tail';
}

function inPlaceBonus(prevType: CharType, curType: CharType): number {
  const role = charRoleOfType(prevType, curType);
  if (role === 'head') {
    return BONUS_HEAD;
  }
  if (role === 'camel') {
    return BONUS_CAMEL;
  }
  if (role === 'break') {
    return BONUS_BREAK;
  }
  return 0;
}

function asciiLower(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code >= 0x41 && code <= 0x5a) {
    return String.fromCharCode(code + 0x20);
  }
  return ch;
}

// Rust char_equal: exact equality when case-sensitive, ASCII-only
// case folding otherwise. Non-ASCII letters never fold.
function charEqual(a: string, b: string, caseSensitive: boolean): boolean {
  if (caseSensitive) {
    return a === b;
  }
  return asciiLower(a) === asciiLower(b);
}

// Rust cheap_matches: greedy earliest subsequence positions, one
// per pattern character, or null when a pattern character cannot
// be matched after the previous one.
function cheapMatches(
  choice: readonly string[],
  pattern: readonly string[],
  caseSensitive: boolean,
): number[] | null {
  const firstMatchIndices: number[] = [];
  let patternIdx = 0;
  for (let idx = 0; idx < choice.length; idx += 1) {
    if (patternIdx >= pattern.length) {
      break;
    }
    const c = choice[idx] as string;
    const p = pattern[patternIdx] as string;
    if (charEqual(c, p, caseSensitive)) {
      firstMatchIndices.push(idx);
      patternIdx += 1;
    }
  }
  if (patternIdx >= pattern.length) {
    return firstMatchIndices;
  }
  return null;
}

function containsAsciiUpper(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 0x41 && code <= 0x5a) {
      return true;
    }
  }
  return false;
}

export interface SkimMatchResult {
  score: number;
  indices: number[];
}

export class SkimMatcherV2 {
  private readonly caseMode: SkimCaseMode;

  constructor(caseMode: SkimCaseMode = 'smart') {
    this.caseMode = caseMode;
  }

  fuzzyIndices(choice: string, pattern: string): SkimMatchResult | null {
    if (pattern === '') {
      return { score: 0, indices: [] };
    }

    const caseSensitive =
      this.caseMode === 'respect'
        ? true
        : this.caseMode === 'ignore'
          ? false
          : containsAsciiUpper(pattern);

    const choiceChars = Array.from(choice);
    const patternChars = Array.from(pattern);

    const firstMatchIndices = cheapMatches(choiceChars, patternChars, caseSensitive);
    if (firstMatchIndices === null) {
      return null;
    }

    const cols = choiceChars.length + 1;
    const rows = patternChars.length + 1;
    const matrix: MatrixCell[] = [];
    for (let i = 0; i < rows * cols; i += 1) {
      matrix.push(defaultCell());
    }
    const at = (row: number, col: number): number => row * cols + col;

    // In-place bonuses, one per choice character, stored at the
    // column of the following character; the first character bonus
    // is multiplied (reference build_in_place_bonus).
    const inPlaceBonuses: number[] = new Array<number>(cols).fill(0);
    let prevCh = '\0';
    for (let j = 0; j < choiceChars.length; j += 1) {
      const cCh = choiceChars[j] as string;
      inPlaceBonuses[j + 1] = inPlaceBonus(charTypeOf(prevCh), charTypeOf(cCh));
      prevCh = cCh;
    }
    if (inPlaceBonuses.length > 1) {
      inPlaceBonuses[1] = (inPlaceBonuses[1] as number) * BONUS_FIRST_CHAR_MULTIPLIER;
    }

    // Seed cells: the reset column before each row's first match,
    // and row 0 with p_score = gap_extension (reference
    // build_score_matrix preamble).
    resetCell(matrix[at(0, 0)] as MatrixCell);
    for (let i = 1; i < rows; i += 1) {
      resetCell(matrix[at(i, firstMatchIndices[i - 1] as number)] as MatrixCell);
    }
    for (let j = 0; j < cols; j += 1) {
      const cell = matrix[at(0, j)] as MatrixCell;
      resetCell(cell);
      cell.pScore = GAP_EXTENSION;
    }

    for (let i = 0; i < patternChars.length; i += 1) {
      const pCh = patternChars[i] as string;
      const row = i + 1;
      const rowPrev = i;
      const toSkip = firstMatchIndices[i] as number;

      for (let j = 0; j < choiceChars.length - toSkip; j += 1) {
        const cCh = choiceChars[toSkip + j] as string;
        const col = toSkip + j + 1;
        const colPrev = toSkip + j;
        const idxCur = at(row, col);
        const idxLast = at(row, colPrev);
        const idxPrev = at(rowPrev, colPrev);

        // M matrix: M[i][j] = match(i, j) + max(M[i-1][j-1] +
        // consecutive, P[i-1][j-1]); -infinity when the characters
        // do not match.
        const matchScore = calculateMatchScore(cCh, pCh, caseSensitive);
        if (matchScore !== null) {
          const prevMatchScore = (matrix[idxPrev] as MatrixCell).mScore;
          const prevSkipScore = (matrix[idxPrev] as MatrixCell).pScore;
          const prevMatchBonus = (matrix[idxLast] as MatrixCell).bonus;
          const inPlace = inPlaceBonuses[col] as number;
          const consecutiveBonus = Math.max(
            prevMatchBonus,
            Math.max(inPlace, BONUS_CONSECUTIVE),
          );
          (matrix[idxLast] as MatrixCell).bonus = consecutiveBonus;
          const scoreMatch = prevMatchScore + consecutiveBonus;
          const scoreSkip = prevSkipScore + inPlace;
          const curCell = matrix[idxCur] as MatrixCell;
          if (scoreMatch >= scoreSkip) {
            curCell.mScore = scoreMatch + matchScore;
            curCell.mMove = 'match';
          } else {
            curCell.mScore = scoreSkip + matchScore;
            curCell.mMove = 'skip';
          }
        } else {
          const curCell = matrix[idxCur] as MatrixCell;
          curCell.mScore = NEG_INFINITY;
          curCell.mMove = 'skip';
          curCell.bonus = 0;
        }

        // P matrix: P[i][j] = max(gap_start + gap_extend +
        // M[i][j-1], gap_extend + P[i][j-1]).
        const prevMatchScore =
          GAP_START + GAP_EXTENSION + (matrix[idxLast] as MatrixCell).mScore;
        const prevSkipScore = GAP_EXTENSION + (matrix[idxLast] as MatrixCell).pScore;
        const curCell = matrix[idxCur] as MatrixCell;
        if (prevMatchScore >= prevSkipScore) {
          curCell.pScore = prevMatchScore;
          curCell.pMove = 'match';
        } else {
          curCell.pScore = prevSkipScore;
          curCell.pMove = 'skip';
        }
      }
    }

    // Best score on the last row at or after the last pattern
    // character's first match; the LAST maximum wins ties
    // (reference max_by_key).
    const firstColOfLastRow = firstMatchIndices[firstMatchIndices.length - 1] as number;
    const lastRow = patternChars.length;
    let bestCol = firstColOfLastRow;
    let bestScore = (matrix[at(lastRow, firstColOfLastRow)] as MatrixCell).mScore;
    for (let col = firstColOfLastRow + 1; col < cols; col += 1) {
      const score = (matrix[at(lastRow, col)] as MatrixCell).mScore;
      if (score >= bestScore) {
        bestScore = score;
        bestCol = col;
      }
    }

    // Backtrack the matched positions (reference fuzzy()).
    const positions: number[] = [];
    let i = rows - 1;
    let j = bestCol;
    let trackM = true;
    let currentMove: Movement = 'match';
    const firstColFirstRow = firstMatchIndices[0] as number;
    while (i > 0 && j > firstColFirstRow) {
      if (currentMove === 'match') {
        positions.push(j - 1);
      }
      const cell = matrix[at(i, j)] as MatrixCell;
      currentMove = trackM ? cell.mMove : cell.pMove;
      if (trackM) {
        i -= 1;
      }
      j -= 1;
      trackM = currentMove === 'match';
    }
    positions.reverse();

    return { score: bestScore, indices: positions };
  }

  fuzzyMatch(choice: string, pattern: string): number | null {
    const result = this.fuzzyIndices(choice, pattern);
    return result === null ? null : result.score;
  }
}

// Reference calculate_match_score: 16 for a match, minus 2 on a
// case-insensitive case mismatch, floored at 0. The score is a
// u16 in the reference; here it is a plain number.
function calculateMatchScore(c: string, p: string, caseSensitive: boolean): number | null {
  if (!charEqual(c, p, caseSensitive)) {
    return null;
  }
  let bonus = 0;
  if (!caseSensitive && p !== c) {
    bonus += PENALTY_CASE_MISMATCH;
  }
  return Math.max(0, SCORE_MATCH + bonus);
}
