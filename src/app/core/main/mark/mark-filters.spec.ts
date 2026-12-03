// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// DA-11-13: the list filter must see full text, not the 500
// character preview. filterMarks itself searches whatever text it
// is given, so these tests pin the invariant the loader fix relies
// on: a term that only occurs past character 500 matches a
// full-text mark and misses the same mark truncated to a preview.
// The mobile stream therefore loads full marks (fetchFullMarks)
// while a search term is active.
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from "vitest";

import type { Mark } from "@/db/marks";
import { filterMarks } from "./mark-filters";

function mark(overrides: Partial<Mark> & { id: number }): Mark {
  return {
    tagId: 1,
    type: "text",
    url: "",
    deleted: 0,
    createdAt: 1794660000000,
    ...overrides,
  };
}

const SEARCH = { search: "kunciunik", timePreset: "all" as const };

describe("DA-11-13 filter over full text vs 500-character preview", () => {
  it("finds a term that only occurs past character 500 in a full-text mark", () => {
    const full = mark({
      id: 1,
      content: "a".repeat(600) + " kunciunik",
    });
    expect(filterMarks([full], SEARCH).map((item) => item.id)).toEqual([1]);
  });

  it("misses the same term in a 500-character preview, which is why the loader must fetch full text while searching", () => {
    const preview = mark({
      id: 1,
      content: Array.from("a".repeat(600) + " kunciunik")
        .slice(0, 500)
        .join(""),
    });
    expect(filterMarks([preview], SEARCH)).toEqual([]);
  });

  it("finds a term inside the first 500 characters in both shapes", () => {
    const full = mark({ id: 1, content: "kunciunik " + "a".repeat(600) });
    const preview = mark({
      id: 1,
      content: Array.from(full.content ?? "")
        .slice(0, 500)
        .join(""),
    });
    expect(filterMarks([full], SEARCH).map((item) => item.id)).toEqual([1]);
    expect(filterMarks([preview], SEARCH).map((item) => item.id)).toEqual([1]);
  });
});
