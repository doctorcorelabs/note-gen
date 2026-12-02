// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the explicit OFF branches of the plugin UI
// fallbacks (DA13-N04).
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from 'vitest'

import {
  shouldFallBackFromUnavailablePluginSection,
  shouldFallBackFromUnavailablePluginTab,
} from './plugin-off-fallback'

describe('shouldFallBackFromUnavailablePluginSection', () => {
  it('falls back when the kill switch is active, without waiting for init', () => {
    expect(
      shouldFallBackFromUnavailablePluginSection({
        isPluginSection: true,
        sectionAvailable: false,
        initialized: false,
        killSwitchActive: true,
      }),
    ).toBe(true)
  })

  it('falls back once initialized, even with the kill switch off', () => {
    expect(
      shouldFallBackFromUnavailablePluginSection({
        isPluginSection: true,
        sectionAvailable: false,
        initialized: true,
        killSwitchActive: false,
      }),
    ).toBe(true)
  })

  it('waits when the kill switch is off and init has not finished', () => {
    expect(
      shouldFallBackFromUnavailablePluginSection({
        isPluginSection: true,
        sectionAvailable: false,
        initialized: false,
        killSwitchActive: false,
      }),
    ).toBe(false)
  })

  it('never falls back for an available section or a non-plugin section', () => {
    expect(
      shouldFallBackFromUnavailablePluginSection({
        isPluginSection: true,
        sectionAvailable: true,
        initialized: false,
        killSwitchActive: true,
      }),
    ).toBe(false)
    expect(
      shouldFallBackFromUnavailablePluginSection({
        isPluginSection: false,
        sectionAvailable: false,
        initialized: true,
        killSwitchActive: true,
      }),
    ).toBe(false)
  })
})

describe('shouldFallBackFromUnavailablePluginTab', () => {
  it('falls back when the kill switch is active, without waiting for init', () => {
    expect(
      shouldFallBackFromUnavailablePluginTab({
        settingsReady: true,
        activeTabAvailable: false,
        pluginsInitialized: false,
        killSwitchActive: true,
      }),
    ).toBe(true)
  })

  it('falls back once initialized, even with the kill switch off', () => {
    expect(
      shouldFallBackFromUnavailablePluginTab({
        settingsReady: true,
        activeTabAvailable: false,
        pluginsInitialized: true,
        killSwitchActive: false,
      }),
    ).toBe(true)
  })

  it('waits when the kill switch is off and init has not finished', () => {
    expect(
      shouldFallBackFromUnavailablePluginTab({
        settingsReady: true,
        activeTabAvailable: false,
        pluginsInitialized: false,
        killSwitchActive: false,
      }),
    ).toBe(false)
  })

  it('never falls back before settings are ready or for an available tab', () => {
    expect(
      shouldFallBackFromUnavailablePluginTab({
        settingsReady: false,
        activeTabAvailable: false,
        pluginsInitialized: false,
        killSwitchActive: true,
      }),
    ).toBe(false)
    expect(
      shouldFallBackFromUnavailablePluginTab({
        settingsReady: true,
        activeTabAvailable: true,
        pluginsInitialized: true,
        killSwitchActive: true,
      }),
    ).toBe(false)
  })
})
