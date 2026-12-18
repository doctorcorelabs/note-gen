import { invoke } from '@tauri-apps/api/core'
import { Store } from '@tauri-apps/plugin-store'
import { create } from 'zustand'
import {
  buildKeyRefForConnector,
  createDefaultConnectorRegistry,
  normalizeConnectorRegistry,
  PRESET_CONNECTOR_SEEDS,
  slugifyConnectorId,
  validateConnectorInput,
  validateHttpBaseUrl,
  type MuseConnectorAuthMode,
  type MuseConnectorCategory,
  type MuseConnectorEntry,
  type MuseConnectorRegistryState,
  type MuseConnectorTestResult,
} from '@/lib/muse-deep'

const MUSE_CONNECTORS_STORE_FILE = 'muse-connectors.json'

export interface SaveCustomConnectorInput {
  id?: string
  label: string
  category: MuseConnectorCategory
  baseUrl: string
  authMode: MuseConnectorAuthMode
  testPath?: string
  hint?: string
  apiKey?: string
  deleteApiKey?: boolean
  isEditing?: boolean
}

interface MuseConnectorsStoreState {
  loaded: boolean
  connectors: MuseConnectorEntry[]
  keyExistsById: Record<string, boolean>
  testingConnectorId: string | null
  loadConnectors: () => Promise<void>
  refreshKeyStatuses: (connectors?: MuseConnectorEntry[]) => Promise<void>
  setConnectorKey: (connectorId: string, secret: string) => Promise<void>
  deleteConnectorKey: (connectorId: string) => Promise<void>
  updatePresetBaseUrl: (connectorId: string, baseUrl: string) => Promise<void>
  resetPresetBaseUrl: (connectorId: string) => Promise<void>
  saveCustomConnector: (input: SaveCustomConnectorInput) => Promise<MuseConnectorEntry>
  deleteCustomConnector: (connectorId: string) => Promise<void>
  testConnector: (connectorId: string) => Promise<MuseConnectorTestResult>
}

async function persistConnectors(connectors: MuseConnectorEntry[]): Promise<void> {
  // Re-normalize before persisting to guarantee no secret fields can ever be written to disk.
  const cleanState: MuseConnectorRegistryState = normalizeConnectorRegistry({
    version: 1,
    connectors,
  })
  const store = await Store.load(MUSE_CONNECTORS_STORE_FILE)
  await store.set('version', cleanState.version)
  await store.set('connectors', cleanState.connectors)
  await store.save()
}

const initialRegistry = createDefaultConnectorRegistry()

export const useMuseConnectorsStore = create<MuseConnectorsStoreState>((set, get) => ({
  loaded: false,
  connectors: initialRegistry.connectors,
  keyExistsById: {},
  testingConnectorId: null,

  loadConnectors: async () => {
    try {
      const store = await Store.load(MUSE_CONNECTORS_STORE_FILE)
      const version = await store.get<unknown>('version')
      const connectors = await store.get<unknown>('connectors')
      const hadExisting = Array.isArray(connectors) && connectors.length > 0

      const normalized = normalizeConnectorRegistry({ version, connectors })
      if (!hadExisting) {
        await persistConnectors(normalized.connectors)
      }

      set({
        connectors: normalized.connectors,
        loaded: true,
      })
      await get().refreshKeyStatuses(normalized.connectors)
    } catch (error) {
      console.error('Failed to load muse-connectors.json:', error)
      const fallback = createDefaultConnectorRegistry()
      set({
        connectors: fallback.connectors,
        loaded: true,
      })
    }
  },

  refreshKeyStatuses: async (connectorsOverride) => {
    const list = connectorsOverride ?? get().connectors
    const statuses: Record<string, boolean> = {}
    await Promise.all(
      list.map(async (connector) => {
        try {
          statuses[connector.id] = await invoke<boolean>('muse_key_exists', {
            keyRef: connector.keyRef,
          })
        } catch {
          statuses[connector.id] = false
        }
      })
    )
    set({ keyExistsById: statuses })
  },

  setConnectorKey: async (connectorId, secret) => {
    const target = get().connectors.find((item) => item.id === connectorId)
    if (!target) {
      throw new Error('Konektor tidak ditemukan')
    }
    const cleanSecret = secret.trim()
    if (!cleanSecret) {
      throw new Error('API key tidak boleh kosong')
    }
    await invoke('muse_key_set', {
      keyRef: target.keyRef,
      secret: cleanSecret,
    })
    set((state) => ({
      keyExistsById: {
        ...state.keyExistsById,
        [connectorId]: true,
      },
    }))
  },

  deleteConnectorKey: async (connectorId) => {
    const target = get().connectors.find((item) => item.id === connectorId)
    if (!target) {
      throw new Error('Konektor tidak ditemukan')
    }
    await invoke('muse_key_delete', {
      keyRef: target.keyRef,
    })
    set((state) => ({
      keyExistsById: {
        ...state.keyExistsById,
        [connectorId]: false,
      },
    }))
  },

  updatePresetBaseUrl: async (connectorId, baseUrl) => {
    const cleanUrl = baseUrl.trim().replace(/\/+$/, '')
    const err = validateHttpBaseUrl(cleanUrl)
    if (err) {
      throw new Error(err)
    }
    const next = get().connectors.map((item) =>
      item.id === connectorId ? { ...item, baseUrl: cleanUrl } : item
    )
    await persistConnectors(next)
    set({ connectors: next })
  },

  resetPresetBaseUrl: async (connectorId) => {
    const seed = PRESET_CONNECTOR_SEEDS.find((item) => item.id === connectorId)
    if (!seed) return
    const next = get().connectors.map((item) =>
      item.id === connectorId ? { ...item, baseUrl: seed.baseUrl } : item
    )
    await persistConnectors(next)
    set({ connectors: next })
  },

  saveCustomConnector: async (input) => {
    const label = input.label.trim()
    const id = (input.id?.trim() || slugifyConnectorId(label)).toLowerCase()
    const validation = validateConnectorInput({
      id,
      label,
      category: input.category,
      baseUrl: input.baseUrl,
      authMode: input.authMode,
      testPath: input.testPath,
    })
    if (!validation.valid) {
      throw new Error(validation.error || 'Data konektor tidak valid')
    }

    const existing = get().connectors.find((item) => item.id === id)
    if (existing?.isPreset) {
      throw new Error(`ID "${id}" sudah dipakai preset bawaan`)
    }
    if (!input.isEditing && existing) {
      throw new Error(`Konektor dengan ID "${id}" sudah terdaftar`)
    }

    const keyRef = existing?.keyRef || buildKeyRefForConnector(id)
    const trimmedSecret = input.apiKey?.trim() || ''
    if (trimmedSecret) {
      await invoke('muse_key_set', { keyRef, secret: trimmedSecret })
    } else if (input.deleteApiKey && existing) {
      await invoke('muse_key_delete', { keyRef }).catch(() => {})
    }

    const cleanTestPath = input.testPath?.trim()
    const saved: MuseConnectorEntry = {
      id,
      preset: 'custom',
      label,
      category: input.category,
      baseUrl: input.baseUrl.trim().replace(/\/+$/, ''),
      keyRef,
      requiresKey: input.authMode !== 'none',
      isPreset: false,
      authMode: input.authMode,
      testPath: cleanTestPath
        ? cleanTestPath.startsWith('/') || cleanTestPath.startsWith('?')
          ? cleanTestPath
          : `/${cleanTestPath}`
        : undefined,
      hint: input.hint?.trim() || undefined,
      lastTest: existing?.lastTest,
    }

    const nextConnectors = existing
      ? get().connectors.map((item) => (item.id === id ? saved : item))
      : [...get().connectors, saved]

    await persistConnectors(nextConnectors)
    set({ connectors: nextConnectors })
    await get().refreshKeyStatuses(nextConnectors)
    return saved
  },

  deleteCustomConnector: async (connectorId) => {
    const target = get().connectors.find((item) => item.id === connectorId)
    if (!target) return
    if (target.isPreset) {
      throw new Error('Preset bawaan tidak dapat dihapus')
    }
    await invoke('muse_key_delete', { keyRef: target.keyRef }).catch(() => {})
    const nextConnectors = get().connectors.filter((item) => item.id !== connectorId)
    await persistConnectors(nextConnectors)
    set({ connectors: nextConnectors })
    await get().refreshKeyStatuses(nextConnectors)
  },

  testConnector: async (connectorId) => {
    const target = get().connectors.find((item) => item.id === connectorId)
    if (!target) {
      throw new Error('Konektor tidak ditemukan')
    }

    set({ testingConnectorId: connectorId })
    try {
      const result = await invoke<MuseConnectorTestResult>('muse_connector_test', {
        request: {
          preset: target.preset,
          baseUrl: target.baseUrl,
          keyRef: target.keyRef,
          authMode: target.authMode ?? null,
          testPath: target.testPath ?? null,
        },
      })

      const nextConnectors = get().connectors.map((item) =>
        item.id === connectorId ? { ...item, lastTest: result } : item
      )
      await persistConnectors(nextConnectors)
      set({ connectors: nextConnectors })
      return result
    } finally {
      if (get().testingConnectorId === connectorId) {
        set({ testingConnectorId: null })
      }
    }
  },
}))
