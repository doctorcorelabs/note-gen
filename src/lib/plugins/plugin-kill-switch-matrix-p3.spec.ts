// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the kill-switch formula at build phase p3
// (desain E4 seksi 5.2 K12 and seksi 11.3 E4-39): cells A3, A4,
// B3, B4, C3, C4. The phase constant is 'p3' in this build
// (E4 Tahap 1b flip) and cannot change per test in one process,
// so this file mocks the phase module to 'p3' (desain E3 seksi
// 4.9.6: separate file per phase).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// What is pinned here (formula plugin-kill-switch.ts:124-128):
// - A3 override true, p3, web: active.
// - A4 override true, p3, desktop: active.
// - B3 override false, p3, web: inactive (the flip really opens
//   the web path once a GET has succeeded).
// - B4 override false, p3, desktop: inactive.
// - C3 override null, p3, web: active (fail closed; the T-C3
//   prime read is what moves this cell to false at boot).
// - C4 override null, p3, desktop: inactive (anti-deadlock).
//
// The answers are the same as the p1 matrix: once the phase is
// not 'off', the formula is phase-independent. The UI half of
// E4-39 (banner shown while the switch is active, enable locked
// and disable still working per K-UI-12) is pinned as pure
// functions in installed-plugins-tab.spec.ts and unchanged at p3.

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __setTauriInternalsForTests } from '../platform/detect'

vi.mock('./plugin-web-phase', () => ({
  PLUGIN_WEB_PHASE: 'p3',
}))

import {
  __resetPluginKillSwitchOverrideForTests,
  isPluginKillSwitchActive,
  setPluginKillSwitchOverride,
} from './plugin-kill-switch'

describe('kill-switch formula, phase p3 (E4-39)', () => {
  beforeEach(() => {
    __resetPluginKillSwitchOverrideForTests()
    __setTauriInternalsForTests(false)
  })

  it('A3: override true, p3, web is active', () => {
    setPluginKillSwitchOverride(true)
    expect(isPluginKillSwitchActive()).toBe(true)
  })

  it('A4: override true, p3, desktop is active', () => {
    __setTauriInternalsForTests(true)
    try {
      setPluginKillSwitchOverride(true)
      expect(isPluginKillSwitchActive()).toBe(true)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })

  it('B3: override false, p3, web is inactive', () => {
    setPluginKillSwitchOverride(false)
    expect(isPluginKillSwitchActive()).toBe(false)
  })

  it('B4: override false, p3, desktop is inactive', () => {
    __setTauriInternalsForTests(true)
    try {
      setPluginKillSwitchOverride(false)
      expect(isPluginKillSwitchActive()).toBe(false)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })

  it('C3: override null, p3, web is active', () => {
    expect(isPluginKillSwitchActive()).toBe(true)
  })

  it('C4: override null, p3, desktop is inactive', () => {
    __setTauriInternalsForTests(true)
    try {
      expect(isPluginKillSwitchActive()).toBe(false)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })
})
