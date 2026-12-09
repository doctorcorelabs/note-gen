// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

/**
 * Single build-static source of truth for the plugin phase of the web fork.
 *
 * Design F8 section 10.5 names one flag, plugins.webPhase, with values
 * off/p1/p2/p3, read by the host at startup. Before wave 4 no such flag
 * existed in code: the web-chrome plugins flag was declarative with no
 * enforcement consumer, and OFF held only as a composition of separate
 * layers (gated settings page, empty installed list, invoke rejections).
 * This constant is the one value every enforcement site reads (W4-SEC).
 *
 * This module has zero imports on purpose. It must stay importable from
 * any layer, including UI flag registries and platform code, without
 * creating an import cycle. Do not add imports here.
 *
 * Changing this value is a reviewed code change made together with its
 * backend gate, never a runtime toggle. The emergency kill without a
 * redeploy required by F8 section 10.5 (a runtime layer) is NOT
 * implemented here; it remains open work (H4-KILL Q1). The value below
 * is the build ceiling: the MVP build is always OFF whatever any future
 * runtime layer says.
 */

export type PluginWebPhase = 'off' | 'p1' | 'p2' | 'p3'

// E4 (Tahap 1b, desain E4 seksi 12.2 R7): the build phase is 'p3'.
// Flipped together with the per-method enforcement gate at the
// head of invokePluginCapability and with
// PLUGIN_PHASE_GATE_IMPLEMENTED set to true, after the T-C3 prime
// read was verified in place (plugin-host-bridge.tsx). The build
// flip is not a live rollout: the p3 flip for web users stays held
// until the browser cells E4-47 (C3 on p3) and E4-48 (reload F4
// on p3) pass and the E4 closeout AD is recorded.
export const PLUGIN_WEB_PHASE: PluginWebPhase = 'p3'

// Effective phase: see getEffectivePluginWebPhase in
// plugin-phase-sets.ts, the single definition (Tahap0 P-03 merge
// decision). DA13-N02 (G21) requires fail-closed handling: a non-off
// declared phase is treated as off until the per-phase RPC sets, the
// capability filter, and the backend gate have all landed. The
// capability filter lands with DA13-N03 (G-F2-6 W6); the RPC sets and
// the backend gate are G21 (W6-A). G21 landed in E4 (desain E4 seksi
// 4.2, Tahap 1b): the per-method gate at the head of
// invokePluginCapability plus PLUGIN_PHASE_GATE_IMPLEMENTED true,
// so the effective phase is 'p3' in this build; the test in
// plugin-phase-sets.spec.ts locks the current values.
