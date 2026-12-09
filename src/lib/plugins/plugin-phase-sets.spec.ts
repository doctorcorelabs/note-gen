// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the per-phase RPC method sets and phase-honest
// capability metadata (G-F2-6 W6; G21 table deliverable, DA13-N03).
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from 'vitest'

import { PLUGIN_RPC_METHODS } from './runtime/protocol'
import {
  EDITOR_WINDOW_CAPABILITIES,
  getAdvertisedPluginCapabilities,
  getCapabilitiesForPhase,
  getCapabilitiesForSurface,
  getEffectivePluginWebPhase,
  getPluginMethodsForPhase,
  isPluginMethodAllowedForPhase,
  phaseAtLeast,
  PLUGIN_CAPABILITY_METHODS,
  PLUGIN_CAPABILITY_ORDER,
  PLUGIN_PHASE_GATE_IMPLEMENTED,
  WEB_P1_METHODS,
  WEB_P2_METHODS,
  WEB_P3_METHODS,
} from './plugin-phase-sets'

describe('per-phase RPC method sets (G21 table)', () => {
  it('counts P1 39 + P2 13 + P3 3', () => {
    expect(WEB_P1_METHODS.size).toBe(39)
    expect(WEB_P2_METHODS.size).toBe(13)
    expect(WEB_P3_METHODS.size).toBe(3)
  })

  it('sets are disjoint', () => {
    expect(new Set([...WEB_P1_METHODS, ...WEB_P2_METHODS]).size).toBe(52)
    expect(new Set([...WEB_P1_METHODS, ...WEB_P2_METHODS, ...WEB_P3_METHODS]).size).toBe(55)
  })

  it('union is exactly PLUGIN_RPC_METHODS (55/55, no gap, no extra)', () => {
    const union = new Set([...WEB_P1_METHODS, ...WEB_P2_METHODS, ...WEB_P3_METHODS])
    expect([...union].sort()).toEqual([...PLUGIN_RPC_METHODS].sort())
  })

  it('cumulative allowed methods are 0 / 39 / 52 / 55', () => {
    expect(getPluginMethodsForPhase('off').size).toBe(0)
    expect(getPluginMethodsForPhase('p1').size).toBe(39)
    expect(getPluginMethodsForPhase('p2').size).toBe(52)
    expect(getPluginMethodsForPhase('p3').size).toBe(55)
  })

  it('every method in a set is a protocol method', () => {
    const protocol = new Set(PLUGIN_RPC_METHODS)
    for (const method of [...WEB_P1_METHODS, ...WEB_P2_METHODS, ...WEB_P3_METHODS]) {
      expect(protocol.has(method)).toBe(true)
    }
  })
})

describe('phase-honest capabilities (DA13-N03)', () => {
  it('advertises nothing at off', () => {
    expect(getCapabilitiesForPhase('off')).toEqual([])
  })

  it('advertises exactly the 11 P1-only capabilities at p1', () => {
    expect(getCapabilitiesForPhase('p1')).toEqual([
      'embedded-views', 'workspace-views', 'contextual-views',
      'ui-prompts', 'document-rendering', 'document-preview',
      'html-export', 'html-copy', 'clipboard-write', 'file-export', 'editor-styles',
    ])
  })

  it('adds the 4 P2 capabilities at p2', () => {
    expect(getCapabilitiesForPhase('p2')).toEqual([
      'embedded-views', 'workspace-views', 'contextual-views', 'editor-actions', 'records',
      'chat-draft', 'ui-prompts', 'document-rendering', 'document-preview',
      'html-export', 'html-copy', 'clipboard-write', 'file-export', 'editor-styles',
      'related-notes-search',
    ])
  })

  it('adds no ai-generation at p3 and lists 15 (E4, desain E4 seksi 4.1 R2)', () => {
    const capabilities = getCapabilitiesForPhase('p3')
    expect(capabilities).toEqual(
      PLUGIN_CAPABILITY_ORDER.filter((capability) => capability !== 'ai-generation'),
    )
    expect(capabilities).toHaveLength(15)
    expect(capabilities).not.toContain('ai-generation')
    expect(capabilities).not.toContain('terminal')
  })

  it('never advertises a capability whose methods are blocked at that phase', () => {
    for (const phase of ['off', 'p1', 'p2', 'p3'] as const) {
      const allowed = getPluginMethodsForPhase(phase)
      for (const capability of getCapabilitiesForPhase(phase)) {
        for (const method of PLUGIN_CAPABILITY_METHODS[capability]) {
          expect(allowed.has(method)).toBe(true)
        }
      }
    }
  })

  it('editor-window surface advertises only the 6 P1-only capabilities', () => {
    expect(getCapabilitiesForSurface('off', 'editor-window')).toEqual([])
    expect(getCapabilitiesForSurface('p1', 'editor-window')).toEqual([...EDITOR_WINDOW_CAPABILITIES])
    expect(getCapabilitiesForSurface('p3', 'editor-window')).toEqual([...EDITOR_WINDOW_CAPABILITIES])
  })

  it('main surface matches the phase list', () => {
    expect(getCapabilitiesForSurface('p1', 'main')).toEqual(getCapabilitiesForPhase('p1'))
  })
})

describe('effective phase (E4 flip, Tahap 1b)', () => {
  it('the enforcement gate is implemented', () => {
    expect(PLUGIN_PHASE_GATE_IMPLEMENTED).toBe(true)
  })

  it('effective phase is p3', () => {
    expect(getEffectivePluginWebPhase()).toBe('p3')
  })

  it('advertises 15 capabilities on main and 6 on the editor window, never ai-generation', () => {
    expect(getAdvertisedPluginCapabilities('main')).toHaveLength(15)
    expect(getAdvertisedPluginCapabilities('main')).not.toContain('ai-generation')
    expect(getAdvertisedPluginCapabilities('editor-window')).toEqual([...EDITOR_WINDOW_CAPABILITIES])
    expect(getAdvertisedPluginCapabilities('editor-window')).not.toContain('ai-generation')
  })
})

describe('phaseAtLeast (E4 K-P3-2, promoted to the shared module)', () => {
  it('orders off < p1 < p2 < p3', () => {
    expect(phaseAtLeast('off', 'p2')).toBe(false)
    expect(phaseAtLeast('p1', 'p2')).toBe(false)
    expect(phaseAtLeast('p2', 'p2')).toBe(true)
    expect(phaseAtLeast('p3', 'p2')).toBe(true)
    expect(phaseAtLeast('p3', 'p3')).toBe(true)
    expect(phaseAtLeast('p2', 'p3')).toBe(false)
  })
})

describe('per-method phase gate decision (E4-37 core)', () => {
  it('rejects the three p3 methods below p3 and allows them at p3', () => {
    for (const method of ['network.fetch', 'ai.generate', 'ai.cancel'] as const) {
      expect(isPluginMethodAllowedForPhase(method, 'off')).toBe(false)
      expect(isPluginMethodAllowedForPhase(method, 'p1')).toBe(false)
      expect(isPluginMethodAllowedForPhase(method, 'p2')).toBe(false)
      expect(isPluginMethodAllowedForPhase(method, 'p3')).toBe(true)
    }
  })

  it('leaves p1 and p2 methods unchanged', () => {
    expect(isPluginMethodAllowedForPhase('notes.read', 'p1')).toBe(true)
    expect(isPluginMethodAllowedForPhase('notes.read', 'p2')).toBe(true)
    expect(isPluginMethodAllowedForPhase('notes.write', 'p1')).toBe(false)
    expect(isPluginMethodAllowedForPhase('notes.write', 'p2')).toBe(true)
    expect(isPluginMethodAllowedForPhase('notes.write', 'p3')).toBe(true)
    expect(isPluginMethodAllowedForPhase('storage.get', 'off')).toBe(false)
  })
})
