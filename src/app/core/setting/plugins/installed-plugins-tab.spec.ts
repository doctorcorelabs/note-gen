// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the installed tab kill-switch lock rule and the
// commit error mapping (desain E3 seksi 4.6 K-UI-12 and seksi 4.3
// K-UI-5, E3-38 and E3-39, U-K7 and U-K8).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// What is pinned here:
// - K-UI-12 (E3-38): disabled = killSwitchActive && !enabled.
//   A disabled plugin locks while the switch is active; an
//   enabled plugin can still be disabled. With the switch off,
//   nothing locks on this rule.
// - K-UI-5 (E3-39): a commit failure carrying plugin_phase_off
//   (403) maps to installed.enablePhaseOff, plugin_disabled
//   (503) to installed.enableKillSwitch, and revision_conflict
//   (409, or a Conflict error code) to
//   installed.revisionConflictRetry. Any other error maps to
//   null, so the caller shows the raw message.
//
// The DOM wiring (Switch disabled prop, SelectItem disabled
// props, banner) is NOT asserted here: this repo's unit project
// has no DOM environment by design (vitest.config.ts). The rules
// themselves are pure and pinned here.

import { describe, expect, it } from 'vitest'

import { PluginError } from '@notegen/plugin-api'

import {
  isPluginEnableLocked,
  mapPluginCommitErrorToMessageKey,
} from './installed-plugins-tab'

describe('K-UI-12 enable lock (E3-38)', () => {
  it('locks a disabled plugin while the kill switch is active', () => {
    expect(isPluginEnableLocked(true, false)).toBe(true)
  })

  it('leaves an enabled plugin unlockable while the switch is active', () => {
    expect(isPluginEnableLocked(true, true)).toBe(false)
  })

  it('locks nothing while the kill switch is off', () => {
    expect(isPluginEnableLocked(false, false)).toBe(false)
    expect(isPluginEnableLocked(false, true)).toBe(false)
  })
})

describe('commit error mapping (E3-39)', () => {
  it('maps plugin_phase_off (403) to enablePhaseOff', () => {
    expect(mapPluginCommitErrorToMessageKey(
      new Error('Plugin host state commit failed (plugin_phase_off): enabling is off'),
    )).toBe('installed.enablePhaseOff')
    expect(mapPluginCommitErrorToMessageKey(
      new Error('Plugin host state commit failed (http_403): forbidden'),
    )).toBe('installed.enablePhaseOff')
  })

  it('maps plugin_disabled (503) to enableKillSwitch', () => {
    expect(mapPluginCommitErrorToMessageKey(
      new Error('Plugin host state commit failed (plugin_disabled): kill switch active'),
    )).toBe('installed.enableKillSwitch')
    expect(mapPluginCommitErrorToMessageKey(
      new Error('Plugin host state commit failed (http_503): unavailable'),
    )).toBe('installed.enableKillSwitch')
  })

  it('maps revision_conflict (409) to revisionConflictRetry', () => {
    expect(mapPluginCommitErrorToMessageKey(
      new Error('Plugin host state commit failed (revision_conflict): stale revision'),
    )).toBe('installed.revisionConflictRetry')
    expect(mapPluginCommitErrorToMessageKey(
      new Error('Plugin host state commit failed (http_409): conflict'),
    )).toBe('installed.revisionConflictRetry')
    expect(mapPluginCommitErrorToMessageKey(
      new PluginError('Conflict', 'stale revision'),
    )).toBe('installed.revisionConflictRetry')
  })

  it('maps the nativeCode detail when the message does not carry the code', () => {
    expect(mapPluginCommitErrorToMessageKey(
      new PluginError('RuntimeFailure', 'Backend handler failed.', { nativeCode: 'http_503' }),
    )).toBe('installed.enableKillSwitch')
  })

  it('returns null for unrelated errors so the raw message is shown', () => {
    expect(mapPluginCommitErrorToMessageKey(new Error('network down'))).toBeNull()
    expect(mapPluginCommitErrorToMessageKey(new Error('Review the plugin permissions before enabling it'))).toBeNull()
    expect(mapPluginCommitErrorToMessageKey(null)).toBeNull()
  })
})
