// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the T-C3 prime read (desain E3 seksi 4.9.3
// K-C3-1, E3-33 s.d. E3-35, U-K2/U-K3/U-K4).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// The build phase is mocked to 'p1' so the gate answer reflects
// the override on web: in the real 'off' build the gate stays
// active whatever the override says, which would hide exactly
// what these tests pin. The backend and getWorkspacePath are
// mocked; no test sends real HTTP. The store module is loaded
// fresh per test (vi.resetModules, following plugins.spec.ts),
// and the kill-switch module is imported fresh from the same
// registry so the test reads the same override the prime wrote.
//
// What is pinned here:
// - E3-33, switch off: one GET with killSwitchActive false, the
//   prime resolves, the gate answers inactive (the host would
//   start), and the store is NOT initialized by the prime.
// - E3-34, switch on: one GET with killSwitchActive true, the
//   prime resolves, the gate answers active (the host does not
//   start).
// - E3-35, GET fails: the prime still resolves (it never throws),
//   the override stays null, the gate answers active (fail
//   closed), and the host does not start.
//
// The bridge mount itself is not rendered here: this repo's unit
// project has no DOM environment by design (vitest.config.ts).
// What the bridge does with the gate answer (start vs return) is
// the G0 check it already had; these tests pin the prime half of
// the pair, which is the new behavior.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __setTauriInternalsForTests } from '@/lib/platform/detect'
import { deriveWebWorkspaceId } from '@/lib/plugins/workspace-id'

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

vi.mock('@/stores/setting', () => ({
  default: { getState: () => ({ developerMode: false }) },
}))

vi.mock('@/lib/plugins/plugin-web-phase', () => ({
  PLUGIN_WEB_PHASE: 'p1',
}))

vi.setConfig({ testTimeout: 30_000 })

function webSlice(killSwitchActive: boolean): Record<string, unknown> {
  return {
    revision: 0,
    state: {},
    killSwitchActive,
    phase: 'p1',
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

async function loadGateFresh(): Promise<typeof import('@/lib/plugins/plugin-kill-switch')> {
  return import('@/lib/plugins/plugin-kill-switch')
}

describe('primePluginKillSwitch (T-C3, E3-33 s.d. E3-35)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __setTauriInternalsForTests(false)
    mockGetWorkspacePath.mockResolvedValue({ path: 'article', isCustom: false })
    mockListInstalledPluginPackages.mockResolvedValue([])
    mockReadPluginHostState.mockResolvedValue(webSlice(false))
    mockCommitPluginHostState.mockResolvedValue(undefined)
  })

  afterEach(async () => {
    __setTauriInternalsForTests(false)
    const { __resetPlatformForTests } = await import('@/lib/platform')
    __resetPlatformForTests()
  })

  it('E3-33: switch off, one GET, gate inactive, store not initialized', async () => {
    const expectedId = deriveWebWorkspaceId('@notegen-default-workspace')
    const store = await loadStoreFresh()
    const gate = await loadGateFresh()

    await expect(store.primePluginKillSwitch()).resolves.toBeUndefined()

    expect(mockReadPluginHostState).toHaveBeenCalledTimes(1)
    expect(mockReadPluginHostState).toHaveBeenCalledWith(expectedId)
    expect(gate.isPluginKillSwitchActive()).toBe(false)
    expect(store.usePluginStore.getState().initialized).toBe(false)
    expect(mockListInstalledPluginPackages).not.toHaveBeenCalled()
  })

  it('E3-34: switch on, one GET, gate active', async () => {
    mockReadPluginHostState.mockResolvedValue(webSlice(true))
    const store = await loadStoreFresh()
    const gate = await loadGateFresh()

    await expect(store.primePluginKillSwitch()).resolves.toBeUndefined()

    expect(mockReadPluginHostState).toHaveBeenCalledTimes(1)
    expect(gate.isPluginKillSwitchActive()).toBe(true)
    expect(store.usePluginStore.getState().initialized).toBe(false)
  })

  it('E3-35: GET fails, prime still resolves, override stays null, gate active', async () => {
    mockReadPluginHostState.mockRejectedValueOnce(new Error('GET failed'))
    const store = await loadStoreFresh()
    const gate = await loadGateFresh()

    await expect(store.primePluginKillSwitch()).resolves.toBeUndefined()

    expect(mockReadPluginHostState).toHaveBeenCalledTimes(1)
    expect(gate.isPluginKillSwitchActive()).toBe(true)
    expect(store.usePluginStore.getState().initialized).toBe(false)
    expect(mockListInstalledPluginPackages).not.toHaveBeenCalled()
  })
})
