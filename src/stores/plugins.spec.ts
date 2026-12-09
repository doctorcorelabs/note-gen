// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Behavior specs for the F4 web workspace id (desain F4 seksi
// 5.1): the plugin store must send the same workspaceId on
// every reload on web, and must keep the desktop behavior of
// reading the stored id from the local V1 document.
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// A reload is simulated by clearing the module registry with
// vi.resetModules() and re-importing the store, which gives a
// fresh module-level persistedState exactly like a fresh page
// load. The backend and getWorkspacePath are mocked; no test
// sends real HTTP and no test touches the Tauri shell, except
// the desktop case which sets the Tauri marker through the
// test seam in platform/detect. The real platform registry is
// used with the web adapters registered fresh after every
// module reset, following backend.spec.ts.
//
// What is pinned here:
// - Web, default workspace key: the workspaceId sent to
//   readPluginHostState and commitPluginHostState is identical
//   on the first load and on the simulated reload, and equals
//   deriveWebWorkspaceId('@notegen-default-workspace').
// - Web, custom workspace key: the id is stable across the
//   simulated reload and differs from the default-key id.
// - Desktop (Tauri marker set): initialize still uses the id
//   stored in the V1 document returned by the read (the old
//   behavior), so the desktop path is unchanged by F4.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __setTauriInternalsForTests } from '@/lib/platform/detect'
import { deriveWebWorkspaceId } from '@/lib/plugins/workspace-id'
import type { InstalledPlugin } from '@/lib/plugins/internal-types'

const mockGetWorkspacePath = vi.fn()
const mockReadPluginHostState = vi.fn()
const mockCommitPluginHostState = vi.fn()
const mockListInstalledPluginPackages = vi.fn()

vi.mock('@/lib/workspace', () => ({
  getWorkspacePath: (...args: unknown[]) => mockGetWorkspacePath(...args),
}))

vi.mock('@/lib/plugins/backend', () => ({
  confirmPluginPackageActivation: vi.fn(),
  commitPluginHostState: (...args: unknown[]) => mockCommitPluginHostState(...args),
  fetchPluginMarketCatalog: vi.fn(),
  fetchPluginMarketStatistics: vi.fn(),
  getAppVersion: vi.fn(),
  getPluginPlatform: vi.fn(),
  importDevelopmentPlugin: vi.fn(),
  installPluginFromMarket: vi.fn(),
  listInstalledPluginPackages: (...args: unknown[]) => mockListInstalledPluginPackages(...args),
  readPluginHostState: (...args: unknown[]) => mockReadPluginHostState(...args),
  rollbackPluginPackage: vi.fn(),
  uninstallPluginPackage: vi.fn(),
}))

// The setting store graph is too heavy for a unit test (it pulls
// the app config, sync queue, editor, and theme modules). The
// plugin store only reads useSettingStore.getState()
// .developerMode inside importDevelopment, which no test here
// calls, so a stub is enough.
vi.mock('@/stores/setting', () => ({
  default: { getState: () => ({ developerMode: false }) },
}))

// A fresh module import of the store graph on the first test
// takes seconds (module re-evaluation after resetModules),
// close to the 5s default timeout; give this file headroom.
vi.setConfig({ testTimeout: 30_000 })

const WEB_SLICE = {
  revision: 0,
  state: {},
  killSwitchActive: false,
  phase: 'off',
}

function newDesktopDocument(storedId: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    revision: 0,
    packageRevision: 0,
    workspaceIds: { '@notegen-default-workspace': storedId },
    workspaces: {},
    deviceSettings: {},
    failures: {},
    developerSources: {},
    pendingUpdates: {},
    allWorkspacePlugins: {},
  }
}

async function loadStoreFresh(): Promise<typeof import('@/stores/plugins')> {
  vi.resetModules()
  const { __resetPlatformForTests } = await import('@/lib/platform')
  const { registerWebAdapters } = await import('@/lib/platform/wiring')
  __resetPlatformForTests()
  registerWebAdapters()
  return import('@/stores/plugins')
}

describe('plugin store workspace id across reloads (F4)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __setTauriInternalsForTests(false)
    mockGetWorkspacePath.mockResolvedValue({ path: 'article', isCustom: false })
    mockListInstalledPluginPackages.mockResolvedValue([])
    mockReadPluginHostState.mockResolvedValue({ ...WEB_SLICE })
    mockCommitPluginHostState.mockResolvedValue(undefined)
  })

  afterEach(async () => {
    __setTauriInternalsForTests(false)
    const { __resetPlatformForTests } = await import('@/lib/platform')
    __resetPlatformForTests()
  })

  it('web default workspace: the same id on first load and on reload', async () => {
    const expectedId = deriveWebWorkspaceId('@notegen-default-workspace')
    expect(expectedId).toBe('ws-3f044a208a26bd57')

    const first = await loadStoreFresh()
    await first.usePluginStore.getState().initialize()
    expect(first.usePluginStore.getState().currentWorkspaceId).toBe(expectedId)
    expect(mockReadPluginHostState).toHaveBeenCalledWith(expectedId)
    expect(mockCommitPluginHostState).toHaveBeenCalledWith(
      expect.any(Number),
      expect.anything(),
      expectedId,
    )

    // Simulated reload: a fresh module registry, same mocks.
    const second = await loadStoreFresh()
    await second.usePluginStore.getState().initialize()
    expect(second.usePluginStore.getState().currentWorkspaceId).toBe(expectedId)
    const readCalls = mockReadPluginHostState.mock.calls.map((call) => call[0])
    expect(readCalls).toContain(expectedId)
    expect(new Set(readCalls).size).toBe(1)
    const commitCalls = mockCommitPluginHostState.mock.calls.map((call) => call[2])
    expect(commitCalls).toEqual([expectedId, expectedId])
  })

  it('web custom workspace: a stable id that differs from the default key id', async () => {
    mockGetWorkspacePath.mockResolvedValue({ path: '/tmp/ws-a', isCustom: true })
    const expectedId = deriveWebWorkspaceId('/tmp/ws-a')
    expect(expectedId).toBe('ws-121ab8fb624e8990')
    expect(expectedId).not.toBe(deriveWebWorkspaceId('@notegen-default-workspace'))

    const first = await loadStoreFresh()
    await first.usePluginStore.getState().initialize()
    expect(first.usePluginStore.getState().currentWorkspaceId).toBe(expectedId)

    const second = await loadStoreFresh()
    await second.usePluginStore.getState().initialize()
    expect(second.usePluginStore.getState().currentWorkspaceId).toBe(expectedId)
    const readCalls = mockReadPluginHostState.mock.calls.map((call) => call[0])
    expect(new Set(readCalls).size).toBe(1)
    expect(readCalls[0]).toBe(expectedId)
  })

  it('desktop: initialize still uses the id stored in the local V1 document', async () => {
    __setTauriInternalsForTests(true)
    const storedId = 'stored-desktop-id-001'
    mockReadPluginHostState.mockResolvedValue(newDesktopDocument(storedId))

    const first = await loadStoreFresh()
    await first.usePluginStore.getState().initialize()
    expect(first.usePluginStore.getState().currentWorkspaceId).toBe(storedId)
    expect(mockCommitPluginHostState).toHaveBeenCalledWith(
      expect.any(Number),
      expect.anything(),
      storedId,
    )

    // Simulated reload: the document still carries the stored id.
    const second = await loadStoreFresh()
    await second.usePluginStore.getState().initialize()
    expect(second.usePluginStore.getState().currentWorkspaceId).toBe(storedId)
    const commitCalls = mockCommitPluginHostState.mock.calls.map((call) => call[2])
    expect(commitCalls).toEqual([storedId, storedId])
  })
})

describe('plugin settings per plugin (E3-40)', () => {
  const workspaceId = deriveWebWorkspaceId('@notegen-default-workspace')

  beforeEach(() => {
    vi.clearAllMocks()
    __setTauriInternalsForTests(false)
    mockGetWorkspacePath.mockResolvedValue({ path: 'article', isCustom: false })
    mockListInstalledPluginPackages.mockResolvedValue([])
    mockReadPluginHostState.mockResolvedValue({ ...WEB_SLICE })
    mockCommitPluginHostState.mockResolvedValue(undefined)
  })

  const settingPlugin = {
    manifest: {
      id: 'settings-plugin',
      name: 'Settings',
      version: '1.0.0',
      apiVersion: '1',
      minAppVersion: '0.1.0',
      platforms: ['desktop'],
      permissions: {},
      contributes: {
        settings: [
          { key: 'greeting', scope: 'workspace', type: 'string', title: 'Greeting', description: '' },
        ],
      },
    },
    source: 'development',
    activeVersion: '1.0.0',
    pendingActivation: false,
    installedAt: '2026-09-01T00:00:00.000Z',
    contentHash: 'sha256:settings',
    verified: false,
  } as unknown as InstalledPlugin

  it('a workspace setting commit carries the value and the store keeps it', async () => {
    const store = await loadStoreFresh()
    store.usePluginStore.setState({
      currentWorkspaceId: workspaceId,
      currentWorkspaceKey: '@notegen-default-workspace',
      installed: [settingPlugin],
    })

    await store.usePluginStore.getState().setSetting('settings-plugin', 'greeting', 'halo')

    expect(mockCommitPluginHostState).toHaveBeenCalledTimes(1)
    const committed = mockCommitPluginHostState.mock.calls[0][1] as {
      workspaces: Record<string, Record<string, { settings: Record<string, unknown> }>>
    }
    expect(committed.workspaces[workspaceId]['settings-plugin'].settings.greeting).toBe('halo')
    expect(
      store.usePluginStore.getState().workspaceStates[workspaceId]?.['settings-plugin']?.settings.greeting,
    ).toBe('halo')
  })

  it('a write with a stale fingerprint is rejected client-side before any commit', async () => {
    mockReadPluginHostState.mockImplementationOnce(async () => {
      // The package changed between the setSetting call and the
      // commit read: the fingerprint captured at call time is stale.
      const { usePluginStore } = await import('@/stores/plugins')
      usePluginStore.setState({
        installed: [{ ...settingPlugin, contentHash: 'sha256:changed' }],
      })
      return { ...WEB_SLICE }
    })
    const store = await loadStoreFresh()
    store.usePluginStore.setState({
      currentWorkspaceId: workspaceId,
      currentWorkspaceKey: '@notegen-default-workspace',
      installed: [settingPlugin],
    })

    await expect(
      store.usePluginStore.getState().setSetting('settings-plugin', 'greeting', 'halo'),
    ).rejects.toThrow('changed before the setting could be saved')
    expect(mockCommitPluginHostState).not.toHaveBeenCalled()
  })
})
