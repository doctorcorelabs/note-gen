// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the per-phase plugin capability table (DA13-N03,
// G-F2-6 W6) and the fail-closed effective phase (DA13-N02, G21).
//
// The table is derived from the H4-KILL section 6 method sets with the
// rule that a capability belongs to the highest phase among the RPC
// methods it needs; see plugin-phase-capabilities.ts for the full
// derivation. These tests lock the derived lists exactly, so any
// change to the mapping is a deliberate, reviewed edit.
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from "vitest";

import {
  getEffectivePluginWebPhase,
  getPluginCapabilitiesForPhase,
} from "./plugin-phase-capabilities";
import { PLUGIN_WEB_PHASE } from "./plugin-web-phase";

describe("per-phase plugin capabilities", () => {
  it("advertises nothing while off, on either surface", () => {
    expect(getPluginCapabilitiesForPhase('off')).toEqual([]);
    expect(getPluginCapabilitiesForPhase('off', 'editor-window')).toEqual([]);
  });

  it("advertises exactly the 12 p1 capabilities on the main surface", () => {
    expect(getPluginCapabilitiesForPhase('p1')).toEqual([
      'embedded-views',
      'workspace-views',
      'contextual-views',
      'editor-actions',
      'ui-prompts',
      'document-rendering',
      'document-preview',
      'html-export',
      'html-copy',
      'clipboard-write',
      'file-export',
      'editor-styles',
    ]);
  });

  it("adds records, chat-draft and related-notes-search in p2", () => {
    expect(getPluginCapabilitiesForPhase('p2')).toEqual([
      'embedded-views',
      'workspace-views',
      'contextual-views',
      'editor-actions',
      'ui-prompts',
      'document-rendering',
      'document-preview',
      'html-export',
      'html-copy',
      'clipboard-write',
      'file-export',
      'editor-styles',
      'records',
      'chat-draft',
      'related-notes-search',
    ]);
  });

  it("adds ai-generation in p3 and nothing else", () => {
    expect(getPluginCapabilitiesForPhase('p3')).toEqual([
      ...getPluginCapabilitiesForPhase('p2'),
      'ai-generation',
    ]);
  });

  it("keeps the 6-entry editor-window subset, filtered by phase", () => {
    expect(getPluginCapabilitiesForPhase('p1', 'editor-window')).toEqual([
      'document-rendering',
      'html-export',
      'html-copy',
      'clipboard-write',
      'file-export',
      'editor-styles',
    ]);
    expect(getPluginCapabilitiesForPhase('p3', 'editor-window')).toEqual(
      getPluginCapabilitiesForPhase('p1', 'editor-window'),
    );
  });

  it("is monotonic across phases and never advertises terminal", () => {
    const p1 = getPluginCapabilitiesForPhase('p1');
    const p2 = getPluginCapabilitiesForPhase('p2');
    const p3 = getPluginCapabilitiesForPhase('p3');
    for (const capability of p1) expect(p2).toContain(capability);
    for (const capability of p2) expect(p3).toContain(capability);
    for (const capabilities of [p1, p2, p3]) {
      expect(capabilities).not.toContain('terminal');
    }
    expect(new Set(p3).size).toBe(p3.length);
  });

  it("keeps the effective phase fail-closed at off until G21 lands", () => {
    expect(PLUGIN_WEB_PHASE).toBe('off');
    expect(getEffectivePluginWebPhase()).toBe('off');
  });
});
