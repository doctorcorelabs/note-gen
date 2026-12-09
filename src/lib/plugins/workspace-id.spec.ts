// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the deterministic web workspace id (F4, desain
// F4 seksi 2 and 5.1).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// What is pinned here:
// - The same workspace key always derives the same id, and
//   different keys derive different ids.
// - The pinned vectors were computed independently with Python
//   (FNV-1a 64-bit over the UTF-8 bytes) before implementation,
//   so the spec is not tautological: a change to the hash
//   function fails here.
// - The id is `ws-` plus 16 lowercase hex digits (19 chars),
//   inside the server 128-char workspaceId limit.
// - An empty or blank key throws instead of minting an id from
//   nothing.

import { describe, expect, it } from 'vitest'

import { deriveWebWorkspaceId } from './workspace-id'

describe('deriveWebWorkspaceId (F4)', () => {
  it('derives the pinned id for the default workspace key', () => {
    expect(deriveWebWorkspaceId('@notegen-default-workspace')).toBe('ws-3f044a208a26bd57')
  })

  it('derives the pinned id for a custom workspace path key', () => {
    expect(deriveWebWorkspaceId('/tmp/ws-a')).toBe('ws-121ab8fb624e8990')
  })

  it('derives the pinned id for a Windows-style workspace path key', () => {
    expect(deriveWebWorkspaceId('C:/Users/test/notes')).toBe('ws-039dbb70116d5132')
  })

  it('is deterministic across repeated calls', () => {
    const key = '@notegen-default-workspace'
    expect(deriveWebWorkspaceId(key)).toBe(deriveWebWorkspaceId(key))
  })

  it('derives different ids for different keys', () => {
    const ids = new Set([
      deriveWebWorkspaceId('@notegen-default-workspace'),
      deriveWebWorkspaceId('/tmp/ws-a'),
      deriveWebWorkspaceId('C:/Users/test/notes'),
      deriveWebWorkspaceId('article'),
    ])
    expect(ids.size).toBe(4)
  })

  it('returns a 19-char ws-prefixed lowercase hex id', () => {
    const id = deriveWebWorkspaceId('@notegen-default-workspace')
    expect(id).toMatch(/^ws-[0-9a-f]{16}$/)
    expect(id.length).toBe(19)
  })

  it('throws for an empty or blank key', () => {
    expect(() => deriveWebWorkspaceId('')).toThrow('empty workspace key')
    expect(() => deriveWebWorkspaceId('   ')).toThrow('empty workspace key')
  })
})
