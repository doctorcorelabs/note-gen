// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Word-start containment matching (DA-11-04 + DA-26-07, G-F2-6 W4-A).
//
// Keyword search and the record list filter share one matching
// rule, the one desain-record-search.md 8.3 already states:
// containment, "BUKAN pencocokan substring parsial di tengah kata
// dan BUKAN stemming". A term matches a field only when it occurs
// at the start of a word: position 0, or preceded by a character
// that is not a letter, digit, or underscore. Mid-word occurrences
// ("cat" inside "concatenate", "catat" inside "pencatatan",
// "tulis" inside "menulis") do not match. A word-start prefix
// ("catat" in "catatan", "tulis" in "tulisan", "buy" in "buying")
// does match: the rule is word-start, not whole-word.
//
// Callers pass already-lowercased text and terms; the predicate
// itself does no case folding.

export function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}_]/u.test(char);
}

export function containsTermAtWordStart(text: string, term: string): boolean {
  if (term === '') {
    return false;
  }
  let from = 0;
  for (;;) {
    const at = text.indexOf(term, from);
    if (at === -1) {
      return false;
    }
    if (!isWordChar(text[at - 1])) {
      return true;
    }
    from = at + term.length;
  }
}

export interface WordStartMatch {
  start: number;
  end: number;
}

export function findTermMatchesAtWordStart(text: string, term: string): WordStartMatch[] {
  const matches: WordStartMatch[] = [];
  if (term === '') {
    return matches;
  }
  let from = 0;
  for (;;) {
    const at = text.indexOf(term, from);
    if (at === -1) {
      break;
    }
    if (!isWordChar(text[at - 1])) {
      matches.push({ start: at, end: at + term.length });
    }
    from = at + term.length;
  }
  return matches;
}

export function firstTermMatchAtWordStart(text: string, term: string): number {
  const first = findTermMatchesAtWordStart(text, term)[0];
  return first === undefined ? -1 : first.start;
}
