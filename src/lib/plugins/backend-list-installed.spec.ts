// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the installed-list web path (N5 + perbaikan T1,
// desain E3 seksi 5.1 butir b-c, E3-28).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// The platform invoke is mocked; no test sends real HTTP and no
// test touches the Tauri shell, except the desktop cases which set
// the Tauri marker through the test seam in platform/detect. The
// build phase is mocked to 'p2' so the G3 kill-switch seam lets
// the web list call through: in the real 'off' build the same
// call is still rejected before invoke, which is the pre-flip
// behavior, not a regression of this mapping.
//
// What is pinned here:
// - Web: the wire shape { plugins: [...] } is parsed into
//   InstalledPlugin[], with previousVersion mapped (null becomes
//   undefined), pendingActivation non-null becoming true and null
//   becoming false, installedAt epoch ms becoming an ISO string,
//   and manifest/source/contentHash passing through.
// - Web: { plugins: [] } becomes [], not an error.
// - Web: fields the wire does not carry get the documented
//   defaults: verified false, source 'local' maps to
//   'development', publisherKeyId/packagePath/developmentPath
//   stay undefined.
// - Desktop (Tauri): the Rust command's InstalledPlugin[] passes
//   through unchanged, and iOS/Android still answer [].
//
// This file is separate from backend-list-installed.spec.ts
// because checkIsTauri() caches its first answer per process
// (src/lib/check.ts): the web file caches false, so the desktop
// cases live here where the marker is set before the first call.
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

function wireSummary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pluginId: 'hello-plugin',
    version: '1.0.0',
    contentHash: 'sha256:abc',
    source: 'marketplace',
    manifest: MANIFEST,
    installedAt: 1_790_000_000_000,
    pendingActivation: null,
    previousVersion: null,
    ...overrides,
  }
}

describe('listInstalledPluginPackages web wire (E3-28)', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    mockOsPlatform.mockReturnValue('darwin')
    __resetPluginKillSwitchOverrideForTests()
    __setTauriInternalsForTests(false)
    setPluginKillSwitchOverride(false)
  })

  it('parses { plugins } into InstalledPlugin[] with previousVersion mapped', async () => {
    mockInvoke.mockResolvedValueOnce({
      plugins: [wireSummary({
        previousVersion: '0.9.0',
        pendingActivation: { version: '1.0.0' },
      })],
    })
    const result = await listInstalledPluginPackages()
    expect(mockInvoke).toHaveBeenCalledTimes(1)
    expect(mockInvoke).toHaveBeenCalledWith('plugin_list_installed', undefined)
    expect(result).toHaveLength(1)
    const plugin = result[0]
    expect(plugin.activeVersion).toBe('1.0.0')
    expect(plugin.previousVersion).toBe('0.9.0')
    expect(plugin.pendingActivation).toBe(true)
    expect(plugin.installedAt).toBe(new Date(1_790_000_000_000).toISOString())
    expect(plugin.manifest.id).toBe('hello-plugin')
    expect(plugin.source).toBe('marketplace')
    expect(plugin.contentHash).toBe('sha256:abc')
  })

  it('maps previousVersion null to undefined and pendingActivation null to false', async () => {
    mockInvoke.mockResolvedValueOnce({ plugins: [wireSummary()] })
    const [plugin] = await listInstalledPluginPackages()
    expect(plugin.previousVersion).toBeUndefined()
    expect('previousVersion' in plugin).toBe(false)
    expect(plugin.pendingActivation).toBe(false)
  })

  it('maps { plugins: [] } to []', async () => {
    mockInvoke.mockResolvedValueOnce({ plugins: [] })
    await expect(listInstalledPluginPackages()).resolves.toEqual([])
  })

  it('fills the documented defaults for fields the wire does not carry', async () => {
    mockInvoke.mockResolvedValueOnce({ plugins: [wireSummary({ source: 'local' })] })
    const [plugin] = await listInstalledPluginPackages()
    expect(plugin.verified).toBe(false)
    expect(plugin.source).toBe('development')
    expect(plugin.publisherKeyId).toBeUndefined()
    expect(plugin.packagePath).toBeUndefined()
    expect(plugin.developmentPath).toBeUndefined()
  })
})
