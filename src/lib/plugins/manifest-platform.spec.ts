// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the web platform in plugin manifests (F8 section
// 3.1; DA14-N05, DA14-N06).
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from 'vitest'

import { isPluginError, PluginError } from '@notegen/plugin-api'

import { assertPluginCompatibility, parsePluginManifest } from './manifest'

function baseManifest(): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: 'com.example.platform-test',
    name: 'Platform test',
    version: '0.1.0',
    apiVersion: '^0.1.0',
    minAppVersion: '0.39.2',
    platforms: ['desktop'],
    entry: 'main.js',
    activationEvents: [],
    permissions: {},
    contributes: {},
  }
}

function parseErrorCode(value: unknown): string | undefined {
  try {
    parsePluginManifest(value)
  } catch (error) {
    if (isPluginError(error)) return error.code
    throw error
  }
  return undefined
}

describe('parsePluginManifest platform list (DA14-N05)', () => {
  it('accepts web as a declared platform', () => {
    const manifest = baseManifest()
    manifest.platforms = ['web']
    expect(parsePluginManifest(manifest).platforms).toEqual(['web'])
  })

  it('accepts desktop and web together', () => {
    const manifest = baseManifest()
    manifest.platforms = ['desktop', 'web']
    expect(parsePluginManifest(manifest).platforms).toEqual(['desktop', 'web'])
  })

  it('accepts all four platform spellings', () => {
    const manifest = baseManifest()
    manifest.platforms = ['desktop', 'ios', 'android', 'web']
    expect(parsePluginManifest(manifest).platforms).toEqual(['desktop', 'ios', 'android', 'web'])
  })

  it('rejects more than four platforms', () => {
    const manifest = baseManifest()
    manifest.platforms = ['desktop', 'ios', 'android', 'web', 'desktop']
    expect(parseErrorCode(manifest)).toBe('InvalidManifest')
  })

  it('rejects an unknown platform spelling', () => {
    const manifest = baseManifest()
    manifest.platforms = ['windows']
    expect(parseErrorCode(manifest)).toBe('InvalidManifest')
  })
})

describe('assertPluginCompatibility (DA14-N06)', () => {
  it('accepts a web-only manifest on the web host', () => {
    const manifest = baseManifest()
    manifest.platforms = ['web']
    const parsed = parsePluginManifest(manifest)
    expect(() =>
      assertPluginCompatibility(parsed, { appVersion: '0.39.2', platform: 'web' }),
    ).not.toThrow()
  })

  it('accepts a desktop manifest on the web host (execution platform, not a badge)', () => {
    const parsed = parsePluginManifest(baseManifest())
    expect(() =>
      assertPluginCompatibility(parsed, { appVersion: '0.39.2', platform: 'web' }),
    ).not.toThrow()
  })

  it('rejects a manifest declaring only ios or android', () => {
    const manifest = baseManifest()
    manifest.platforms = ['ios', 'android']
    const parsed = parsePluginManifest(manifest)
    expect(() =>
      assertPluginCompatibility(parsed, { appVersion: '0.39.2', platform: 'web' }),
    ).toThrowError(PluginError)
    expect(() =>
      assertPluginCompatibility(parsed, { appVersion: '0.39.2', platform: 'web' }),
    ).toThrowError(/does not declare a platform/)
  })

  it('still enforces the minimum app version and API range', () => {
    const parsed = parsePluginManifest(baseManifest())
    expect(() =>
      assertPluginCompatibility(parsed, { appVersion: '0.39.1', platform: 'web' }),
    ).toThrowError(/requires NoteGen 0.39.2 or newer/)
    expect(() =>
      assertPluginCompatibility(parsed, { appVersion: '0.39.2', platform: 'web', apiVersion: '0.2.0' }),
    ).toThrowError(/is not supported/)
  })
})
