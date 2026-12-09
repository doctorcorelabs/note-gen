// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Desktop half of the installed-list tests (N5 + perbaikan T1,
// desain E3 seksi 5.1 butir d, E3-28). Separate file from
// backend-list-installed.spec.ts because checkIsTauri() caches its
// first answer per process (src/lib/check.ts).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// What is pinned here:
// - Desktop (Tauri): the Rust command's InstalledPlugin[] passes
//   through unchanged.
// - iOS/Android still answer [] without invoking anything.

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __setTauriInternalsForTests } from '@/lib/platform/detect'

import {
  __resetPluginKillSwitchOverrideForTests,
  setPluginKillSwitchOverride,
} from './plugin-kill-switch'

const platformMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  osPlatform: vi.fn((): string => 'darwin'),
}))

const mockInvoke = platformMocks.invoke
const mockOsPlatform = platformMocks.osPlatform

vi.mock('@/lib/platform', async () => {
  const detect = await import('@/lib/platform/detect')
  return {
    platform: {
      invoke: {
        invoke: (command: string, args?: Record<string, unknown>) => platformMocks.invoke(command, args),
      },
      os: {
        platform: () => platformMocks.osPlatform(),
      },
    },
    isTauri: () => detect.isTauri(),
  }
})

vi.mock('@/lib/plugins/plugin-web-phase', () => ({
  PLUGIN_WEB_PHASE: 'p2',
}))

import { listInstalledPluginPackages } from './backend'

const MANIFEST = {
  id: 'hello-plugin',
  name: 'Hello',
  version: '1.0.0',
  apiVersion: '1',
  minAppVersion: '0.1.0',
  platforms: ['desktop'],
  permissions: {},
  contributes: {},
}

describe('listInstalledPluginPackages desktop path (E3-28)', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    mockOsPlatform.mockReturnValue('darwin')
    __resetPluginKillSwitchOverrideForTests()
    __setTauriInternalsForTests(true)
    setPluginKillSwitchOverride(false)
  })

  it('passes the Tauri command array through unchanged', async () => {
    const installed = [{
      manifest: MANIFEST,
      source: 'marketplace',
      activeVersion: '1.0.0',
      previousVersion: '0.9.0',
      pendingActivation: false,
      installedAt: '2026-09-01T00:00:00.000Z',
      contentHash: 'sha256:abc',
      verified: true,
    }]
    mockInvoke.mockResolvedValueOnce(installed)
    await expect(listInstalledPluginPackages()).resolves.toEqual(installed)
    expect(mockInvoke).toHaveBeenCalledWith('plugin_list_installed', undefined)
  })

  it('still answers [] on iOS and Android', async () => {
    mockOsPlatform.mockReturnValue('ios')
    await expect(listInstalledPluginPackages()).resolves.toEqual([])
    expect(mockInvoke).not.toHaveBeenCalled()
  })
})
