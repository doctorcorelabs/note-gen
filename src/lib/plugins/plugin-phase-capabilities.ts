// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Per-phase plugin capabilities (DA13-N03, G-F2-6 W6). F8 section 10.5
// requires the capabilities metadata advertised to a plugin to reflect
// its phase honestly, and H4-KILL G8 requires that nothing is advertised
// while OFF. Before this module, broker.ts and the worker hardcoded the
// full 16-capability list (minus terminal), so a plugin running on p1
// would see ai-generation and records even though those methods are
// blocked in that phase.
//
// Derivation, not invention. No design document maps capability names to
// phases explicitly, so the mapping below is derived from the per-phase
// RPC method sets in H4-KILL section 6 (P1 39 + P2 13 + P3 3 = 55,
// matching PLUGIN_RPC_METHODS in runtime/protocol.ts) with one stated
// rule: a capability belongs to the highest phase among the RPC methods
// it needs. A capability whose methods span phases is therefore gated
// at the highest of them; that is the conservative reading, and V3-42
// (or the G21 verifier) must re-match this table when it re-matches the
// method sets.
//
//   capability            methods behind it                    phase
//   embedded-views        ui.views.* (display-only)           p1
//   workspace-views       ui.views.*                           p1
//   contextual-views      ui.views.*                           p1
//   editor-actions        commands.executeHost, ui dialogs     p1
//   ui-prompts            ui.prompt, ui.showNotice             p1
//   document-rendering    documents.render                     p1
//   document-preview      resource-only documentPreviews       p1
//   html-export           documents.exportHtml                 p1
//   html-copy             documents.copyHtml                   p1
//   clipboard-write       clipboard.write                      p1
//   file-export           files.export                         p1
//   editor-styles         editor.setStyles/clearStyles         p1
//   records               records.list/read (p1) + create/     p2
//                         update (p2)
//   chat-draft            chat.setDraft                        p2
//   related-notes-search  notes.searchRelated                  p2
//   ai-generation         ai.generate, ai.cancel               p3
//
// 'terminal' never appears in any phase (F8 section 5.2 item 2).
//
// This module is the single source for the advertised list. The broker
// (createPluginContext) and the worker (initialize message) both read
// it through getPluginCapabilitiesForPhase with the effective phase
// from plugin-web-phase.ts, so the two lists cannot drift apart.

import type { PluginCapability } from '@notegen/plugin-api'

import {
  getEffectivePluginWebPhase,
  type PluginWebPhase,
} from './plugin-web-phase'

export type { PluginWebPhase }
export { getEffectivePluginWebPhase }

/** Capabilities available in phase p1 (12 of 16). */
const PLUGIN_CAPABILITIES_P1: readonly PluginCapability[] = [
  'embedded-views',
  'workspace-views',
  'contextual-views',
  'editor-actions',
  'ui-prompts',
  'document-rendering',
  'document-preview',
  'html-export',
  'html-copy',
  'clipboard-write',
  'file-export',
  'editor-styles',
]

/** Capabilities added in phase p2 (3 more, 15 of 16). */
const PLUGIN_CAPABILITIES_P2_ADD: readonly PluginCapability[] = [
  'records',
  'chat-draft',
  'related-notes-search',
]

/** Capabilities added in phase p3 (1 more, 16 of 16). */
const PLUGIN_CAPABILITIES_P3_ADD: readonly PluginCapability[] = [
  'ai-generation',
]

/**
 * Capabilities the host may advertise on a surface for a phase. OFF
 * advertises nothing. The editor-window surface keeps its 6-entry
 * subset, filtered by the same phase rule.
 */
export function getPluginCapabilitiesForPhase(
  phase: PluginWebPhase,
  surface: 'main' | 'editor-window' = 'main',
): readonly PluginCapability[] {
  if (phase === 'off') return []
  const capabilities: PluginCapability[] = [...PLUGIN_CAPABILITIES_P1]
  if (phase === 'p2' || phase === 'p3') capabilities.push(...PLUGIN_CAPABILITIES_P2_ADD)
  if (phase === 'p3') capabilities.push(...PLUGIN_CAPABILITIES_P3_ADD)
  if (surface === 'editor-window') {
    const editorWindowCapabilities: readonly PluginCapability[] = [
      'document-rendering',
      'html-export',
      'html-copy',
      'clipboard-write',
      'file-export',
      'editor-styles',
    ]
    return capabilities.filter((capability) => editorWindowCapabilities.includes(capability))
  }
  return capabilities
}
