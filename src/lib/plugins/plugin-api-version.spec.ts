// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Locks the fork-owned protocol version (DA-14-N13) to the SDK export:
// if either side moves, this spec fails loudly instead of letting the
// contract script be the only tripwire.
//
// Run: `pnpm vitest run --project unit src/lib/plugins/plugin-api-version.spec.ts`
// from the repo root.

import { describe, expect, it } from 'vitest'
import { PLUGIN_API_VERSION } from '@notegen/plugin-api'
import { FORK_PLUGIN_API_VERSION } from './plugin-api-version'

describe('fork plugin API version', () => {
  it('matches the SDK protocol version', () => {
    expect(FORK_PLUGIN_API_VERSION).toBe(PLUGIN_API_VERSION)
  })

  it('is a plain semver triple', () => {
    expect(FORK_PLUGIN_API_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
  })
})
