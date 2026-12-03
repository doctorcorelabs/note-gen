// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the fork plugin platform values (F8 section 3.1;
// DA14-N05).
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from 'vitest'

import {
  isForkPluginPlatform,
  manifestDeclaresExecutionPlatform,
  PLUGIN_EXECUTION_PLATFORMS,
} from './plugin-platform'

describe('fork plugin platform', () => {
  it('execution platforms are desktop and web', () => {
    expect([...PLUGIN_EXECUTION_PLATFORMS]).toEqual(['desktop', 'web'])
  })

  it('recognizes all four platform spellings', () => {
    expect(isForkPluginPlatform('desktop')).toBe(true)
    expect(isForkPluginPlatform('ios')).toBe(true)
    expect(isForkPluginPlatform('android')).toBe(true)
    expect(isForkPluginPlatform('web')).toBe(true)
    expect(isForkPluginPlatform('windows')).toBe(false)
    expect(isForkPluginPlatform('')).toBe(false)
  })

  it('accepts a manifest declaring desktop or web', () => {
    expect(manifestDeclaresExecutionPlatform(['desktop'])).toBe(true)
    expect(manifestDeclaresExecutionPlatform(['web'])).toBe(true)
    expect(manifestDeclaresExecutionPlatform(['desktop', 'web'])).toBe(true)
    expect(manifestDeclaresExecutionPlatform(['desktop', 'ios'])).toBe(true)
  })

  it('rejects a manifest declaring only ios or android', () => {
    expect(manifestDeclaresExecutionPlatform(['ios'])).toBe(false)
    expect(manifestDeclaresExecutionPlatform(['android'])).toBe(false)
    expect(manifestDeclaresExecutionPlatform(['ios', 'android'])).toBe(false)
    expect(manifestDeclaresExecutionPlatform([])).toBe(false)
  })
})
