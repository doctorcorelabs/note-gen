// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the external-change decision (D2, demo Kirim 1
// ulangan 5 Des 2026). Runner: Vitest, unit project
// (vitest run --project unit). DOM-free and store-free.

import { describe, expect, it } from "vitest";

import {
  decideExternalChange,
  OWN_SAVE_SUPPRESSION_MS,
  type ExternalChangeDecision,
} from "./external-change-decision";

const NOW = 1_000_000;

function decide(
  overrides: Partial<Parameters<typeof decideExternalChange>[0]> = {},
): ExternalChangeDecision {
  return decideExternalChange({
    cachedContent: "saved text",
    lastSavedContent: "saved text",
    editorHasUnflushedChanges: false,
    saveStatus: "saved",
    lastOwnSaveAt: 0,
    now: NOW,
    ...overrides,
  });
}

describe("decideExternalChange", () => {
  it("reloads silently when the editor is clean and the cache matches the server", () => {
    expect(decide()).toBe("reload");
  });

  it("reloads silently when the cache is unknown and the editor is clean", () => {
    expect(decide({ cachedContent: undefined })).toBe("reload");
    expect(decide({ lastSavedContent: null })).toBe("reload");
  });

  it("shows the banner when the cache holds edits the server does not have", () => {
    expect(decide({ cachedContent: "saved text plus typing" })).toBe("banner");
  });

  it("suppresses an own-save echo inside the recency window", () => {
    expect(
      decide({ lastOwnSaveAt: NOW - OWN_SAVE_SUPPRESSION_MS + 100 }),
    ).toBe("suppress-own-save");
  });

  it("stops suppressing an own-save echo once the window has passed", () => {
    expect(
      decide({ lastOwnSaveAt: NOW - OWN_SAVE_SUPPRESSION_MS - 1 }),
    ).toBe("reload");
  });

  it("never reloads while TipTap still holds unflushed keystrokes", () => {
    // The cache still equals the last saved content here, which is
    // exactly the window where a reload would wipe the tail of the
    // paragraph the user just typed.
    expect(decide({ editorHasUnflushedChanges: true })).toBe("banner");
  });

  it("never reloads while a save for this path is queued or in flight", () => {
    expect(decide({ saveStatus: "pending" })).toBe("banner");
    expect(decide({ saveStatus: "saving" })).toBe("banner");
  });

  it("never reloads while a failed save still holds newer content", () => {
    expect(decide({ saveStatus: "failed" })).toBe("banner");
  });

  it("still suppresses an own-save echo even when the editor is dirty", () => {
    // Recency wins: the event is this tab's own write, so there is
    // nothing to reload and nothing to warn about.
    expect(
      decide({
        editorHasUnflushedChanges: true,
        saveStatus: "pending",
        lastOwnSaveAt: NOW - 100,
      }),
    ).toBe("suppress-own-save");
  });

  it("shows the banner for a genuine external change after the window", () => {
    expect(
      decide({
        cachedContent: "local edits",
        lastSavedContent: "server text",
        lastOwnSaveAt: NOW - OWN_SAVE_SUPPRESSION_MS - 1,
      }),
    ).toBe("banner");
  });
});
