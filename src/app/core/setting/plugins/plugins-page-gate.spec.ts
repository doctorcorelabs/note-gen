// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the plugins settings page gate (desain E3 seksi
// 4.2, E3-37, U-K6) and the marketplace tab state (K-UI-6).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// What is pinned here:
// - Gate: effective phase off and p1 keep the disabled panel;
//   p2 opens the full page; p3 opens it too (phaseAtLeast, never
//   === 'p2').
// - phaseAtLeast orders the phases off < p1 < p2 < p3 (E4 K-P3-2:
//   promoted from the page to plugin-phase-sets.ts; this file
//   imports it from its new home).
// - The marketplace tab is closed on web in E4 (desain E4 seksi
//   4.5 R3: stays closed, opening it needs a separate design
//   decision; the E3 comment that it "opens in E4" was an
//   assumption, corrected in E4) and open on desktop (Tauri
//   marker). E4-38: the page opens at p3 with no new tab and the
//   market tab stays closed on web at p3.
//
// Render-level assertions (disabled panel vs full page, kill
// switch banner, K-UI-12 switch locking in the DOM) are NOT in
// this file: this repo's unit project has no DOM environment by
// design (vitest.config.ts). The gate decision itself is pure
// and pinned here; the banner and lock rules are pinned as pure
// functions in installed-plugins-tab.spec.ts.

import { beforeEach, describe, expect, it } from 'vitest'

import { __setTauriInternalsForTests } from '@/lib/platform/detect'
import { phaseAtLeast } from '@/lib/plugins/plugin-phase-sets'

import {
  isPluginMarketplaceOpen,
  pluginsSettingsPageOpenForPhase,
} from './page'

describe('plugins settings page gate (E3-37)', () => {
  beforeEach(() => {
    __setTauriInternalsForTests(false)
  })

  it('phase off keeps the disabled panel', () => {
    expect(pluginsSettingsPageOpenForPhase('off')).toBe(false)
  })

  it('phase p1 keeps the disabled panel', () => {
    expect(pluginsSettingsPageOpenForPhase('p1')).toBe(false)
  })

  it('phase p2 opens the full page', () => {
    expect(pluginsSettingsPageOpenForPhase('p2')).toBe(true)
  })

  it('phase p3 also opens the full page', () => {
    expect(pluginsSettingsPageOpenForPhase('p3')).toBe(true)
  })

  it('phaseAtLeast orders off < p1 < p2 < p3', () => {
    expect(phaseAtLeast('off', 'p2')).toBe(false)
    expect(phaseAtLeast('p1', 'p2')).toBe(false)
    expect(phaseAtLeast('p2', 'p2')).toBe(true)
    expect(phaseAtLeast('p3', 'p2')).toBe(true)
    expect(phaseAtLeast('p3', 'p3')).toBe(true)
    expect(phaseAtLeast('p2', 'p3')).toBe(false)
  })
})

describe('plugin marketplace tab state (K-UI-6, E4-38)', () => {
  beforeEach(() => {
    __setTauriInternalsForTests(false)
  })

  it('is closed on web, including at p3 (E4: stays closed, no new tab)', () => {
    expect(isPluginMarketplaceOpen()).toBe(false)
    expect(pluginsSettingsPageOpenForPhase('p3')).toBe(true)
  })

  it('is open on desktop', () => {
    __setTauriInternalsForTests(true)
    try {
      expect(isPluginMarketplaceOpen()).toBe(true)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })
})
