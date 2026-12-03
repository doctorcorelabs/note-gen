// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the web platform and version answers (DA14-N05,
// DA14-N06).
//
// Runner: Vitest, unit project (vitest run --project unit).

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  __resetPlatformForTests,
  registerPlatformAdapter,
} from '@/lib/platform'
import { createWebOsAdapter } from '@/lib/platform/os/os.web'

import { getAppVersion, getPluginPlatform } from './backend'

describe('getPluginPlatform (DA14-N05)', () => {
  it('returns web in the web build, not desktop', async () => {
    await expect(getPluginPlatform()).resolves.toBe('web')
  })
})

describe('getAppVersion (DA14-N06)', () => {
  beforeEach(() => {
    __resetPlatformForTests()
    registerPlatformAdapter('os', createWebOsAdapter(), ['web'])
  })

  afterEach(() => {
    __resetPlatformForTests()
  })

  it('returns the fork version from the OS adapter, not 0.0.0', async () => {
    // Pinned to the web adapter constant (os.web.ts FORK_APP_VERSION,
    // the upstream base version from src-tauri/tauri.conf.json).
    await expect(getAppVersion()).resolves.toBe('0.39.2')
  })
})
