// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Explicit OFF branches for the plugin UI fallbacks (DA13-N04).
//
// The settings dialog and the left sidebar fall back to a safe
// section/tab when the active plugin section or tab is unavailable.
// Those fallbacks used to wait for the plugin host to finish
// initializing (`initialized`), which never happens while the kill
// switch is active: the host refuses to initialize at all. The
// fallback therefore needs an explicit OFF branch: when the kill
// switch is active, the plugin surface is known to be empty right
// now, so falling back does not need to wait.
//
// The decision is kept pure here so it is unit-testable (the
// components run in a DOM environment). The components pass the
// kill-switch state in; they never set `initialized` to true on
// this path (the worker file warns that faking initialization
// breaks the mobile page gating).
//
// A false return means "wait": the host may still initialize and
// the section or tab may still appear. A true return means "fall
// back now".

/** Fall back from a plugin setting section that is not available. */
export function shouldFallBackFromUnavailablePluginSection(args: {
  /** The active section is a plugin section (plugins or a plugin page). */
  isPluginSection: boolean
  /** The plugin section exists (the plugin is installed). */
  sectionAvailable: boolean
  /** The plugin host finished initializing. */
  initialized: boolean
  /** The kill switch is active (phase 'off'). */
  killSwitchActive: boolean
}): boolean {
  if (!args.isPluginSection || args.sectionAvailable) return false
  return args.initialized || args.killSwitchActive
}

/** Fall back from a plugin left-sidebar tab that is not available. */
export function shouldFallBackFromUnavailablePluginTab(args: {
  /** Settings have loaded. */
  settingsReady: boolean
  /** The active tab exists. */
  activeTabAvailable: boolean
  /** The plugin host finished initializing. */
  pluginsInitialized: boolean
  /** The kill switch is active (phase 'off'). */
  killSwitchActive: boolean
}): boolean {
  if (!args.settingsReady || args.activeTabAvailable) return false
  return args.pluginsInitialized || args.killSwitchActive
}
