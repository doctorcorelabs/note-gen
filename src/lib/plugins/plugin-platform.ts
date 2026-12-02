// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Fork plugin platform values (F8 section 3.1; DA14-N05).
//
// The upstream plugin-api SDK does not know 'web': PluginPlatform is
// 'desktop' | 'ios' | 'android' in 0.1.14, and the SDK is not forked.
// The fork therefore carries its own widened union at the seam and
// compares platform values through the helpers here, never by
// casting a 'web' value into the SDK type.
//
// Execution platforms are the platforms on which the fork runtime
// can run a plugin: the Tauri desktop shell ('desktop') and the web
// build ('web'). A manifest that declares only 'ios' or 'android'
// is not executable here. A manifest that declares 'desktop' or
// 'web' (or both) is accepted; which of the two the plugin was built
// for is a compatibility badge for market work (DA14-K03), not a
// rejection at activation time.

import type { PluginPlatform } from '@notegen/plugin-api'

/** Plugin platform as the fork runtime sees it (SDK union plus web). */
export type ForkPluginPlatform = PluginPlatform | 'web'

/** Platforms on which the fork runtime can execute a plugin. */
export const PLUGIN_EXECUTION_PLATFORMS: readonly ForkPluginPlatform[] = ['desktop', 'web']

/** True for a platform value the fork runtime understands. */
export function isForkPluginPlatform(value: string): value is ForkPluginPlatform {
  return value === 'desktop' || value === 'ios' || value === 'android' || value === 'web'
}

/**
 * True when a manifest declares at least one platform the fork can
 * execute on. The declared list is read as plain strings on purpose:
 * the SDK type cannot spell 'web', and this helper is the one place
 * that bridges the two spellings.
 */
export function manifestDeclaresExecutionPlatform(platforms: readonly string[]): boolean {
  return platforms.some((platform) => platform === 'desktop' || platform === 'web')
}
