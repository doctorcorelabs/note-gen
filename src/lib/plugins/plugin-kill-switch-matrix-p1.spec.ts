// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the kill-switch formula at build phase p1
// (desain E3 seksi 4.9.4, E3-36, U-K5): cells A3, A4, B3, B4,
// C3, C4. The phase constant is 'off' in this build and cannot
// change per test in one process, so this file mocks the phase
// module to 'p1' (desain seksi 4.9.6: separate file per phase).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// What is pinned here (formula plugin-kill-switch.ts:124-128):
// - A3 override true, p1, web: active.
// - A4 override true, p1, desktop: active.
// - B3 override false, p1, web: inactive (the flip really opens
//   the web path once a GET has succeeded).
// - B4 override false, p1, desktop: inactive.
// - C3 override null, p1, web: active (fail closed; the T-C3
//   prime read is what moves this cell to false at boot).
// - C4 override null, p1, desktop: inactive (anti-deadlock).

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __setTauriInternalsForTests } from '../platform/detect'

vi.mock('./plugin-web-phase', () => ({
  PLUGIN_WEB_PHASE: 'p1',
}))

import {
  __resetPluginKillSwitchOverrideForTests,
  isPluginKillSwitchActive,
  setPluginKillSwitchOverride,
} from './plugin-kill-switch'

describe('kill-switch formula, phase p1 (E3-36)', () => {
  beforeEach(() => {
    __resetPluginKillSwitchOverrideForTests()
    __setTauriInternalsForTests(false)
  })

  it('A3: override true, p1, web is active', () => {
    setPluginKillSwitchOverride(true)
    expect(isPluginKillSwitchActive()).toBe(true)
  })

  it('A4: override true, p1, desktop is active', () => {
    __setTauriInternalsForTests(true)
    try {
      setPluginKillSwitchOverride(true)
      expect(isPluginKillSwitchActive()).toBe(true)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })

  it('B3: override false, p1, web is inactive', () => {
    setPluginKillSwitchOverride(false)
    expect(isPluginKillSwitchActive()).toBe(false)
  })

  it('B4: override false, p1, desktop is inactive', () => {
    __setTauriInternalsForTests(true)
    try {
      setPluginKillSwitchOverride(false)
      expect(isPluginKillSwitchActive()).toBe(false)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })

  it('C3: override null, p1, web is active', () => {
    expect(isPluginKillSwitchActive()).toBe(true)
  })

  it('C4: override null, p1, desktop is inactive', () => {
    __setTauriInternalsForTests(true)
    try {
      expect(isPluginKillSwitchActive()).toBe(false)
    } finally {
      __setTauriInternalsForTests(false)
    }
  })
})
