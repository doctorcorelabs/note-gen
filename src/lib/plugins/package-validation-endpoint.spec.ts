// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Unit tests for the plugin package validation endpoint call
// (AD-1193, D-1 + D-3).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// What is pinned here: the invoke failure kind maps back to the
// PluginError code (exact reason match only; anything else is
// rethrown unchanged), and the kill switch gates the call while
// the web phase is off, like every other plugin backend
// operation. The success path through the live adapter is pinned
// by the handler spec (WebInvokeAdapter + registered handler +
// stub fetch); it cannot run here because the kill switch rejects
// before any invoke while the phase is off.

import { describe, expect, it } from 'vitest'

import { capabilityError } from '@/lib/platform'
import { PluginError } from '@notegen/plugin-api'

import {
  pluginPackageErrorCodeFromInvokeError,
  validatePluginPackage,
} from './package-validation-endpoint'

describe('pluginPackageErrorCodeFromInvokeError (AD-1193)', () => {
  it('returns InvalidManifest for exactly that reason', () => {
    const error = capabilityError('backend_error', 'invoke', 'plugin_validate_package', 'web', 'InvalidManifest')
    expect(pluginPackageErrorCodeFromInvokeError(error)).toBe('InvalidManifest')
  })

  it('returns QuotaExceeded for exactly that reason', () => {
    const error = capabilityError('backend_error', 'invoke', 'plugin_validate_package', 'web', 'QuotaExceeded')
    expect(pluginPackageErrorCodeFromInvokeError(error)).toBe('QuotaExceeded')
  })

  it('returns undefined for any other capability reason', () => {
    const error = capabilityError('backend_error', 'invoke', 'plugin_validate_package', 'web', 'Backend handler failed.')
    expect(pluginPackageErrorCodeFromInvokeError(error)).toBeUndefined()
  })

  it('returns undefined for a plain Error, even one naming the kind', () => {
    expect(
      pluginPackageErrorCodeFromInvokeError(new Error('Plugin package validation failed (InvalidManifest)')),
    ).toBeUndefined()
    expect(pluginPackageErrorCodeFromInvokeError(undefined)).toBeUndefined()
    expect(pluginPackageErrorCodeFromInvokeError('InvalidManifest')).toBeUndefined()
  })
})

describe('validatePluginPackage (AD-1193)', () => {
  it('rejects through the kill switch while the web phase is off', async () => {
    let thrown: unknown
    try {
      await validatePluginPackage(
        [{ path: 'manifest.json', uncompressedSize: 100, compressedSize: 100, isDirectory: false, isSymlink: false }],
        1024,
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(PluginError)
    expect((thrown as PluginError).code).toBe('UnavailableOnPlatform')
  })
})
