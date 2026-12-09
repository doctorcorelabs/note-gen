// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Per-phase RPC method sets and phase-honest capability metadata
// (G-F2-6 W6; G21 table deliverable, AD-1123; DA13-N02, DA14-K01,
// DA13-N03).
//
// The table below is read from code and design, not invented. The
// method inventory is PLUGIN_RPC_METHODS in protocol.ts (55 methods),
// and the per-phase assignment is H4-KILL section 6 (P1 39 + P2 13 +
// P3 3), which follows F8 section 4. A unit test locks the match:
// the three sets are disjoint and their union is exactly
// PLUGIN_RPC_METHODS. If the protocol gains a method, the test fails
// until the table assigns it to a phase.
//
// Fail-closed rule (DA13-N02 recommendation 1): a phase value other
// than 'off' is treated as 'off' until the per-method enforcement
// gate (DA14-K01, part of the G21 staging work) lands.
// PLUGIN_PHASE_GATE_IMPLEMENTED is the single flag that records
// that. Flip it only together with the enforcement check in
// community-runtime.ts / invokePluginCapability. Until then the
// effective phase is always 'off' and no capability is advertised,
// whatever the build constant says.
//
// E4 (Tahap 1b, desain E4 seksi 12.2 R7): the gate landed at the
// head of invokePluginCapability (broker.ts) in the same change
// that flips PLUGIN_PHASE_GATE_IMPLEMENTED below to true and
// PLUGIN_WEB_PHASE to 'p3', after the T-C3 prime read was
// verified in place (plugin-host-bridge.tsx). The build flip is
// not a live rollout: the p3 flip for web users stays held until
// the browser cells E4-47 (C3 on p3) and E4-48 (reload F4 on p3)
// pass and the E4 closeout AD is recorded.

import type { PluginCapability } from '@notegen/plugin-api'

import { PLUGIN_WEB_PHASE, type PluginWebPhase } from './plugin-web-phase'
import { PLUGIN_RPC_METHODS, type PluginRpcMethod } from './runtime/protocol'

/** The 39 read + UI methods of phase P1 (H4-KILL section 6). */
export const WEB_P1_METHODS: ReadonlySet<PluginRpcMethod> = new Set([
  'documents.render', 'documents.release', 'documents.exportHtml', 'documents.copyHtml',
  'clipboard.write', 'files.export',
  'ui.prompt', 'ui.showNotice', 'ui.statusBar.update',
  'ui.views.update', 'ui.views.open', 'ui.views.close', 'ui.views.focus', 'ui.views.getState',
  'ui.openDialog', 'ui.updateDialog', 'ui.closeDialog',
  'commands.executeHost',
  'notes.read', 'notes.list', 'notes.search',
  'records.list', 'records.read', 'records.tags',
  'attachments.read',
  'editor.getActiveEditor', 'editor.getSelection', 'editor.getTarget', 'editor.getTextSnapshot',
  'editor.setStyles', 'editor.clearStyles',
  'storage.get', 'storage.set', 'storage.delete',
  'workspace.getCurrent', 'permissions.query', 'calendar.resolveDay',
  'fileIcons.setRules', 'fileIcons.clear',
])

/** The 13 write methods of phase P2 (H4-KILL section 6). */
export const WEB_P2_METHODS: ReadonlySet<PluginRpcMethod> = new Set([
  'notes.searchRelated', 'notes.openOrCreate', 'notes.prepareForWrite', 'notes.write',
  'notes.move', 'notes.delete',
  'records.create', 'records.update',
  'attachments.create',
  'chat.setDraft',
  'editor.applyEdit', 'editor.applyEdits', 'editor.setSelection',
])

/** The 3 network + AI methods of phase P3 (H4-KILL section 6). */
export const WEB_P3_METHODS: ReadonlySet<PluginRpcMethod> = new Set([
  'ai.generate', 'ai.cancel', 'network.fetch',
])

/** Canonical phase order, shared (E4 K-P3-2): promoted from the
 * local copy in the plugins settings page, which carried the
 * comparison locally until this helper existed. Never compare
 * with === 'p2': that would close p3. */
export const PLUGIN_PHASE_ORDER: readonly PluginWebPhase[] = ['off', 'p1', 'p2', 'p3']

export function phaseAtLeast(phase: PluginWebPhase, minimum: PluginWebPhase): boolean {
  return PLUGIN_PHASE_ORDER.indexOf(phase) >= PLUGIN_PHASE_ORDER.indexOf(minimum)
}

/** Cumulative methods allowed at each phase (off allows none). */
export function getPluginMethodsForPhase(phase: PluginWebPhase): ReadonlySet<PluginRpcMethod> {
  if (phase === 'off') return new Set()
  if (phase === 'p1') return new Set(WEB_P1_METHODS)
  if (phase === 'p2') return new Set([...WEB_P1_METHODS, ...WEB_P2_METHODS])
  return new Set(PLUGIN_RPC_METHODS)
}

/**
 * Pure phase-gate decision (E4, desain E4 seksi 4.2): is this RPC
 * method allowed at this phase? invokePluginCapability calls this
 * with the effective phase at its head; it is the single gate, so
 * no call site checks a phase of its own. fetchNetwork itself
 * does not check a phase (it checks the grant, not the phase).
 */
export function isPluginMethodAllowedForPhase(method: PluginRpcMethod, phase: PluginWebPhase): boolean {
  return getPluginMethodsForPhase(phase).has(method)
}

/**
 * True once the per-method phase enforcement gate (DA14-K01) exists.
 * E4 flips this to true together with the enforcement check at
 * the head of invokePluginCapability (desain E4 seksi 4.2, R7,
 * Tahap 1b) and with PLUGIN_WEB_PHASE set to 'p3'.
 */
export const PLUGIN_PHASE_GATE_IMPLEMENTED = true

/**
 * The phase that actually governs behavior. While the enforcement
 * gate is missing, every declared phase collapses to 'off'.
 */
export function getEffectivePluginWebPhase(): PluginWebPhase {
  if (!PLUGIN_PHASE_GATE_IMPLEMENTED) return 'off'
  return PLUGIN_WEB_PHASE
}

/** Capabilities the fork ever advertises (terminal is never one). */
export type AdvertisedPluginCapability = Exclude<PluginCapability, 'terminal'>

/**
 * RPC methods behind each advertised capability. A capability is
 * advertised at a phase only when every method behind it is allowed
 * at that phase, so the advertised list never promises a method the
 * phase blocks (DA13-N03). Methods with no capability (notes.read,
 * storage.*, workspace.getCurrent, ui.showNotice, ui dialogs,
 * commands.executeHost, permissions.query, calendar.resolveDay,
 * fileIcons.*) make no capability claim either way; they are
 * governed by the phase sets, not by this list.
 *
 * document-preview shares the render methods: a preview is a read
 * of the rendered document, so it promises nothing beyond rendering.
 */
export const PLUGIN_CAPABILITY_METHODS: Readonly<Record<AdvertisedPluginCapability, readonly PluginRpcMethod[]>> = {
  'embedded-views': ['ui.views.update', 'ui.views.open', 'ui.views.close', 'ui.views.focus', 'ui.views.getState'],
  'workspace-views': ['ui.views.update', 'ui.views.open', 'ui.views.close', 'ui.views.focus', 'ui.views.getState'],
  'contextual-views': ['ui.views.update', 'ui.views.open', 'ui.views.close', 'ui.views.focus', 'ui.views.getState'],
  'editor-actions': [
    'editor.getActiveEditor', 'editor.getSelection', 'editor.getTarget', 'editor.getTextSnapshot',
    'editor.setStyles', 'editor.clearStyles',
    'editor.applyEdit', 'editor.applyEdits', 'editor.setSelection',
  ],
  'records': ['records.list', 'records.read', 'records.tags', 'records.create', 'records.update'],
  'chat-draft': ['chat.setDraft'],
  'ai-generation': ['ai.generate', 'ai.cancel'],
  'ui-prompts': ['ui.prompt'],
  'document-rendering': ['documents.render', 'documents.release'],
  'document-preview': ['documents.render', 'documents.release'],
  'html-export': ['documents.exportHtml'],
  'html-copy': ['documents.copyHtml'],
  'clipboard-write': ['clipboard.write'],
  'file-export': ['files.export'],
  'editor-styles': ['editor.setStyles', 'editor.clearStyles'],
  'related-notes-search': ['notes.searchRelated'],
}

/** Canonical advertisement order (the order the broker and worker used). */
export const PLUGIN_CAPABILITY_ORDER: readonly AdvertisedPluginCapability[] = [
  'embedded-views', 'workspace-views', 'contextual-views', 'editor-actions', 'records',
  'chat-draft', 'ai-generation', 'ui-prompts', 'document-rendering', 'document-preview',
  'html-export', 'html-copy', 'clipboard-write', 'file-export', 'editor-styles',
  'related-notes-search',
]

/** The editor-window surface advertises only this P1-only subset. */
export const EDITOR_WINDOW_CAPABILITIES: readonly AdvertisedPluginCapability[] = [
  'document-rendering', 'html-export', 'html-copy', 'clipboard-write', 'file-export', 'editor-styles',
]

export type PluginRuntimeSurface = 'main' | 'editor-window'

/**
 * Capabilities honestly advertised at a declared phase.
 *
 * E4 (desain E4 seksi 4.1, R2): 'ai-generation' is NEVER
 * advertised, at any phase, until a separate AI-transport design
 * builds the route, provider, credentials, limits, and audit for
 * ai.generate / ai.cancel. The p3 method set still contains the
 * two AI methods (the per-method gate covers them), but no
 * transport exists behind them, so advertising the capability
 * would promise a method that always fails. Only an AI-transport
 * design may remove this filter, never an implementation pass.
 * network.fetch has no capability (like notes.read and
 * storage.* it is governed by the phase sets, not this list).
 */
export function getCapabilitiesForPhase(phase: PluginWebPhase): AdvertisedPluginCapability[] {
  const allowed = getPluginMethodsForPhase(phase)
  return PLUGIN_CAPABILITY_ORDER.filter((capability) =>
    capability !== 'ai-generation'
    && PLUGIN_CAPABILITY_METHODS[capability].every((method) => allowed.has(method)),
  )
}

/** Capabilities honestly advertised at a declared phase on a surface. */
export function getCapabilitiesForSurface(phase: PluginWebPhase, surface: PluginRuntimeSurface): AdvertisedPluginCapability[] {
  const capabilities = getCapabilitiesForPhase(phase)
  if (surface === 'editor-window') {
    return capabilities.filter((capability) => (EDITOR_WINDOW_CAPABILITIES as readonly string[]).includes(capability))
  }
  return capabilities
}

/** Capabilities advertised right now: derived from the effective phase. */
export function getAdvertisedPluginCapabilities(surface: PluginRuntimeSurface = 'main'): AdvertisedPluginCapability[] {
  return getCapabilitiesForSurface(getEffectivePluginWebPhase(), surface)
}
