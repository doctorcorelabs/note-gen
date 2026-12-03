// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import { platform, PlatformCapabilityError } from '@/lib/platform'
import { PluginError } from '@notegen/plugin-api'

import { assertPluginsEnabled } from '@/lib/plugins/plugin-kill-switch'
import type {
  PluginPackageEntry,
  PluginPackageValidationResult,
} from '@/lib/plugins/package-validation'

/**
 * Client call for POST /api/plugins/validate-package (AD-1193,
 * D-1 + D-3): validate a plugin package entry listing the browser
 * extracted (AD-1166 D-2) by sending it as JSON through the invoke
 * router, never ZIP bytes. Body { entries, archiveBytes }; the
 * server enforces the F8 section 8.2 limits through its mirror of
 * package-validation.ts and answers the standard envelope carrying
 * { totalUncompressedBytes, entryCount }.
 *
 * On failure this throws PluginError 'InvalidManifest' for
 * structural problems or 'QuotaExceeded' for size and count
 * limits, as the module reports them. The kind travels from the
 * server in the envelope (details.pluginError), through the
 * invoke handler as the reason of a PlatformCapabilityError (the
 * adapter rethrows that unchanged), and back into the PluginError
 * here. A failure without a reported kind is rethrown unchanged.
 *
 * The kill switch gates this like every other plugin backend
 * operation: while the web phase is off, it rejects before any
 * invoke. No caller exists yet: the install/import flow that
 * consumes this lands with the 3b package work.
 */

export const PLUGIN_VALIDATE_PACKAGE_COMMAND = 'plugin_validate_package'

/** Fixed PluginError messages, matching the server's fixed wire messages. */
const PLUGIN_PACKAGE_ERROR_MESSAGES: Record<'InvalidManifest' | 'QuotaExceeded', string> = {
  InvalidManifest: 'The plugin package listing is not valid.',
  QuotaExceeded: 'The plugin package exceeds its size or count limit.',
}

/**
 * Read the PluginError kind back out of an invoke failure. Only an
 * exact reason match counts: the handler sets the reason to exactly
 * the kind the server reported, nothing else.
 */
export function pluginPackageErrorCodeFromInvokeError(
  error: unknown,
): 'InvalidManifest' | 'QuotaExceeded' | undefined {
  if (error instanceof PlatformCapabilityError) {
    if (error.reason === 'InvalidManifest' || error.reason === 'QuotaExceeded') {
      return error.reason
    }
  }
  return undefined
}

export async function validatePluginPackage(
  entries: readonly PluginPackageEntry[],
  archiveBytes: number,
): Promise<PluginPackageValidationResult> {
  assertPluginsEnabled()
  try {
    return await platform.invoke.invoke<PluginPackageValidationResult>(PLUGIN_VALIDATE_PACKAGE_COMMAND, {
      entries,
      archiveBytes,
    })
  } catch (error) {
    const code = pluginPackageErrorCodeFromInvokeError(error)
    if (code !== undefined) {
      throw new PluginError(code, PLUGIN_PACKAGE_ERROR_MESSAGES[code])
    }
    throw error
  }
}
