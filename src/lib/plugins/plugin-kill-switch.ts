// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

/**
 * Plugin kill switch: code enforcement for plugins OFF in the web build.
 *
 * Before wave 4, OFF was a composition of separate layers with no single
 * switch: a build-static web-chrome flag with no consumer, a gated
 * settings page, an empty installed list in web mode, and invoke
 * rejections for unbuilt plugin commands. None of those layers checked
 * one shared flag, and the plugin host still initialized in web mode.
 *
 * This module is the single enforcement entry point (W4-SEC, H4-KILL
 * gates G0-G3). Every choke point reads the same value:
 *
 * - G0: PluginHostBridge does not start the host while the switch is active.
 * - G1: PluginHost.initialize returns silently, activate rejects, and
 *   reconcile does nothing while the switch is active.
 * - G2: invokePluginCapability rejects every RPC method at its head
 *   while the switch is active.
 * - G3: invokePluginBackend, the single plugin seam, rejects every
 *   plugin backend command while the switch is active.
 *
 * The switch is web-only. The Tauri desktop shell is exempt because the
 * desktop app is the upstream runtime where plugins run; the exemption
 * reads the shell marker directly through isTauri() from the platform
 * detect leaf, the same marker checkIsTauri() caches for the rest of
 * the plugin seam. The direct read keeps this module free of the
 * platform barrel (no import cycle, unit-testable) and is never stale:
 * the marker is fixed before application code runs. In every
 * non-Tauri runtime, this build is always OFF: the phase constant is
 * 'off', and enabling plugins requires a code change to that constant
 * plus a redeploy. There is no runtime toggle. The phase type is a
 * closed union, so only a source change can supply another value.
 *
 * The desktop-only platform gate in host.ts is not the restraining
 * mechanism on web: getPluginPlatform() reports 'desktop' on web, so
 * that gate passes there by construction. What restrains execution is
 * this switch (G0-G3 above), never the platform gate. The honest
 * platform value ('web') and the app version are separate work
 * (DA-14-N05, DA-14-N06); until they land, no reader may cite the
 * platform gate as protection.
 *
 * Scope limit, stated honestly: this is the build-static layer only.
 * There is no runtime kill that takes effect without a redeploy yet
 * (F8 section 10.5, H4-KILL Q1). The 39 UI surfaces of inventory V2-32
 * are not wired here either; the settings dialog gate that already
 * exists is unchanged. This module closes the host/broker/seam layers,
 * which are the layers that can execute plugin code.
 *
 * Runtime override (AD-1207, desain E1 seksi 2.6 butir iv and
 * seksi 4.2.5, langkah (g)): the server kill-switch state is
 * fetched with every host-state GET (stores/plugins.ts) and kept
 * here as a mutable override. The override is tri-state: null
 * means no GET has succeeded yet. isPluginKillSwitchActive()
 * answers true when the override is active OR the build-static
 * condition above holds, so the override can only ever close
 * the switch further, never open it while the build phase is
 * off. While the build phase is off the web answer stays true
 * whatever the server says; the override becomes the live
 * switch once the phase constant flips (E3), when a null
 * override still fails closed on web until the first GET.
 *
 * The null default is deliberately NOT a plain "active"
 * initial value on the desktop shell: the host bridge (G0)
 * and the host initialize (G1) both consult this function
 * before the plugin store ever runs its first GET, and the
 * store initialize is only reached through the host on the
 * boot path. A default-active override would therefore
 * deadlock desktop startup (the host would never start, so
 * the first GET would never happen and the override would
 * never clear). The desktop shell is exempt by the same
 * build-static condition that exempted it before, so a null
 * override reads as inactive there, exactly like the old
 * condition; a successful local read then sets it false
 * explicitly. On web the null override reads as active
 * through the build-static condition, which is the fail-closed
 * default the design asks for.
 */

import { isTauri } from '../platform/detect'
import { PluginError } from '@notegen/plugin-api'
import { PLUGIN_WEB_PHASE, type PluginWebPhase } from './plugin-web-phase'

export { PLUGIN_WEB_PHASE, type PluginWebPhase }

export const PLUGIN_KILL_SWITCH_MESSAGE =
  'Plugins are off in this build. Plugin execution is disabled by the plugin kill switch.'

/**
 * Last killSwitchActive value received from a host-state GET, or
 * null when no GET has succeeded yet. Set only through
 * setPluginKillSwitchOverride, called by stores/plugins.ts on
 * every successful host-state read.
 */
let runtimeKillSwitchOverride: boolean | null = null

/**
 * Record the server kill-switch state from a successful
 * host-state GET. The store calls this after every successful
 * read: with the server value on the web slice path, and with
 * false on the desktop full-document path (no server switch
 * exists on the local desktop store).
 */
export function setPluginKillSwitchOverride(active: boolean): void {
  runtimeKillSwitchOverride = active
}

/** Test-only reset: forget the last GET value (back to null). */
export function __resetPluginKillSwitchOverrideForTests(): void {
  runtimeKillSwitchOverride = null
}

/**
 * True when no plugin may run in this runtime: the runtime
 * override is active, or the build phase is off and the
 * runtime is not the Tauri desktop shell. Call sites must gate
 * on this function, never on a local copy of the phase value.
 * While the build phase is off the override can only add a
 * true, never remove one; once the phase flips, a null
 * override fails closed on web until the first GET, and the
 * desktop shell stays exempt until its first local read.
 */
export function isPluginKillSwitchActive(): boolean {
  if (runtimeKillSwitchOverride === true) return true
  if (PLUGIN_WEB_PHASE === 'off') return !isTauri()
  return runtimeKillSwitchOverride ?? !isTauri()
}

/** Throw the explicit kill-switch rejection unless plugins may run. */
export function assertPluginsEnabled(): void {
  if (isPluginKillSwitchActive()) {
    throw new PluginError('UnavailableOnPlatform', PLUGIN_KILL_SWITCH_MESSAGE)
  }
}
