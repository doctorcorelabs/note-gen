// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the kill-switch formula at build phase off
// (desain E3 seksi 4.9.4, E3-32, U-K1): cells A1, A2, B1, B2,
// C1, C2. The phase constant is 'p3' in this build (E4 Tahap
// 1b flip), so these six cells mock the phase module to 'off'
// (desain E3 seksi 4.9.6: separate file per phase), like the p1
// file does; the formula's off branch is still pinned, it just
// no longer runs against the real constant.
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// What is pinned here (formula plugin-kill-switch.ts:124-128):
// - A1 override true, off, web: active.
// - A2 override true, off, desktop: active.
// - B1 override false, off, web: active (a false override cannot
//   open the switch while the build phase is off).
// - B2 override false, off, desktop: inactive.
// - C1 override null, off, web: active (fail closed).
// - C2 override null, off, desktop: inactive (anti-deadlock).

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __setTauriInternalsForTests } from '../platform/detect'

vi.mock('./plugin-web-phase', () => ({
  PLUGIN_WEB_PHASE: 'off',
}))

import {
  __resetPluginKillSwitchOverrideForTests,
  isPluginKillSwitchActive,
  setPluginKillSwitchOverride,
} from './plugin-kill-switch'

describe('kill-switch formula, phase off (E3-32)', () => {
  beforeEach(() => {
    __resetPluginKillSwitchOverrideForTests()
    __setTauriInternalsForTests(false)
  })

  it('A1: override true, off, web is active', () => {
    setPluginKillSwitchOverride(true)
    expect(isPluginKillSwitchActive()).toBe(true)
  })

  it('A2: override true, off, desktop is active', () => {
    __setTauriInternalsForTests(true)
    try {
      setPluginKillSwitchOverride(true)
      expect(isPluginKillSwitchActive()).toBe(true)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })

  it('B1: override false, off, web is active', () => {
    setPluginKillSwitchOverride(false)
    expect(isPluginKillSwitchActive()).toBe(true)
  })

  it('B2: override false, off, desktop is inactive', () => {
    __setTauriInternalsForTests(true)
    try {
      setPluginKillSwitchOverride(false)
      expect(isPluginKillSwitchActive()).toBe(false)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })

  it('C1: override null, off, web is active', () => {
    expect(isPluginKillSwitchActive()).toBe(true)
  })

  it('C2: override null, off, desktop is inactive', () => {
    __setTauriInternalsForTests(true)
    try {
      expect(isPluginKillSwitchActive()).toBe(false)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })
})
