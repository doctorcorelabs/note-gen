import { invoke } from '@tauri-apps/api/core'
import { Store } from '@tauri-apps/plugin-store'
import { create } from 'zustand'
import {
  buildKeyRefForAccount,
  createDefaultMuseRegistry,
  normalizeMuseRegistry,
  toSharedAccountSummary,
  validateAccountSlug,
  validateEndpointInputs,
  validateSharedFolderPath,
  validateTargetFolderPath,
  type MuseAccount,
  type MuseAccountReadiness,
  type MuseEndpointTestResponse,
  type MuseHandoffResponse,
  type MuseJobImportResponse,
  type MuseJobSnapshot,
  type MuseOutputType,
  type MuseRegistryState,
  type MuseSharedInitResponse,
} from '@/lib/muse-continuity'

import {
  validateDeepJobForm,
  type MuseDeepDepth,
  type MuseDeepPurpose,
  type MusePackageImportResponse,
} from '@/lib/muse-deep'
import useCanvasStore from '@/stores/canvas'
import { normalizeCanvasDocument, type CanvasProjectType } from '@/types/canvas'

const MUSE_ACCOUNTS_STORE_FILE = 'muse-accounts.json'

export interface SaveMuseAccountInput {
  id: string
  label: string
  accessNote: string
  localMcpLabel?: string
  ready: boolean
  readinessChecks: MuseAccountReadiness
  endpointBaseUrl?: string
  endpointModel?: string
  apiKey?: string
  deleteApiKey?: boolean
  isEditing?: boolean
}

interface MuseStoreState extends MuseRegistryState {
  loaded: boolean
  jobs: MuseJobSnapshot[]
  jobsLoading: boolean
  jobsError: string | null
  keyExistsByAccount: Record<string, boolean>
  lastHandoff: MuseHandoffResponse | null
  loadRegistry: () => Promise<void>
  setSharedFolder: (folder: string) => Promise<void>
  initSharedWorkspace: () => Promise<MuseSharedInitResponse>
  saveAccount: (input: SaveMuseAccountInput) => Promise<MuseAccount>
  deleteAccount: (id: string) => Promise<void>
  switchActiveAccount: (targetAccountId: string, note?: string) => Promise<MuseHandoffResponse>
  clearLastHandoff: () => void
  refreshJobs: () => Promise<MuseJobSnapshot[]>
  createSharedJob: (params: {
    type: MuseOutputType
    title: string
    targetFolder: string
    prompt: string
  }) => Promise<MuseJobSnapshot>
  createDeepJob: (params: {
    topic: string
    purpose: MuseDeepPurpose
    depth: MuseDeepDepth
    language: string
    targetFolder: string
    notes?: string
  }) => Promise<MuseJobSnapshot>
  generateViaEndpoint: (params: {
    type: MuseOutputType
    title: string
    targetFolder: string
    prompt: string
  }) => Promise<MuseJobImportResponse>
  releaseJobClaim: (jobId: string, note?: string) => Promise<MuseJobSnapshot>
  importJobResult: (jobId: string) => Promise<MuseJobImportResponse>
  importDeepPackage: (jobId: string) => Promise<MusePackageImportResponse>
  testAccountEndpoint: (baseUrl: string, keyRef?: string) => Promise<MuseEndpointTestResponse>
  refreshKeyStatuses: (accounts?: MuseAccount[]) => Promise<void>
}

async function persistRegistry(registry: MuseRegistryState): Promise<void> {
  const store = await Store.load(MUSE_ACCOUNTS_STORE_FILE)
  await store.set('sharedFolder', registry.sharedFolder)
  await store.set('activeAccountId', registry.activeAccountId)
  await store.set('accounts', registry.accounts)
  await store.save()
}

const initialRegistry = createDefaultMuseRegistry()

export const useMuseStore = create<MuseStoreState>((set, get) => ({
  ...initialRegistry,
  loaded: false,
  jobs: [],
  jobsLoading: false,
  jobsError: null,
  keyExistsByAccount: {},
  lastHandoff: null,

  loadRegistry: async () => {
    try {
      const store = await Store.load(MUSE_ACCOUNTS_STORE_FILE)
      const sharedFolder = await store.get<unknown>('sharedFolder')
      const activeAccountId = await store.get<unknown>('activeAccountId')
      const accounts = await store.get<unknown>('accounts')
      const hadExisting =
        sharedFolder !== null &&
        sharedFolder !== undefined &&
        Array.isArray(accounts) &&
        accounts.length > 0

      const normalized = normalizeMuseRegistry({
        sharedFolder,
        activeAccountId,
        accounts,
      })

      if (!hadExisting) {
        await persistRegistry(normalized)
      }

      set({
        ...normalized,
        loaded: true,
      })
      await get().refreshKeyStatuses(normalized.accounts)
      await get().refreshJobs()
    } catch (error) {
      console.error('Failed to load muse-accounts.json:', error)
      set({ ...createDefaultMuseRegistry(), loaded: true })
    }
  },

  refreshKeyStatuses: async (accountsOverride) => {
    const accounts = accountsOverride ?? get().accounts
    const statuses: Record<string, boolean> = {}
    await Promise.all(
      accounts.map(async (account) => {
        if (!account.endpoint?.keyRef) {
          statuses[account.id] = false
          return
        }
        try {
          statuses[account.id] = await invoke<boolean>('muse_key_exists', {
            keyRef: account.endpoint.keyRef,
          })
        } catch {
          statuses[account.id] = false
        }
      })
    )
    set({ keyExistsByAccount: statuses })
  },

  setSharedFolder: async (folder) => {
    const clean = folder.trim()
    const error = validateSharedFolderPath(clean)
    if (error) {
      throw new Error(error)
    }
    const next: MuseRegistryState = {
      sharedFolder: clean,
      activeAccountId: get().activeAccountId,
      accounts: get().accounts,
    }
    await persistRegistry(next)
    set({ sharedFolder: clean })
    await get().refreshJobs()
  },

  initSharedWorkspace: async () => {
    const state = get()
    const active = state.accounts.find((acc) => acc.id === state.activeAccountId) ?? state.accounts[0]
    const response = await invoke<MuseSharedInitResponse>('muse_shared_init', {
      request: {
        sharedFolder: state.sharedFolder,
        activeAccountId: active.id,
        activeAccountLabel: active.label,
        accounts: state.accounts.map(toSharedAccountSummary),
      },
    })
    await get().refreshJobs()
    return response
  },

  saveAccount: async (input) => {
    const id = input.id.trim().toLowerCase()
    const slugError = validateAccountSlug(id)
    if (slugError) throw new Error(slugError)

    const label = input.label.trim()
    if (!label) throw new Error('Label akun wajib diisi')

    const endpointBaseUrl = input.endpointBaseUrl?.trim() || ''
    const endpointModel = input.endpointModel?.trim() || ''
    const endpointErr = validateEndpointInputs(endpointBaseUrl, endpointModel)
    if (endpointErr) throw new Error(endpointErr)

    const existing = get().accounts.find((acc) => acc.id === id)
    if (!input.isEditing && existing) {
      throw new Error(`Akun dengan ID "${id}" sudah terdaftar`)
    }

    const keyRef = existing?.endpoint?.keyRef || buildKeyRefForAccount(id)
    const endpoint =
      endpointBaseUrl && endpointModel
        ? {
            baseUrl: endpointBaseUrl.replace(/\/+$/, ''),
            model: endpointModel,
            keyRef,
          }
        : undefined

    const trimmedSecret = input.apiKey?.trim() || ''
    if (trimmedSecret) {
      await invoke('muse_key_set', { keyRef, secret: trimmedSecret })
    } else if (input.deleteApiKey || !endpoint) {
      if (existing?.endpoint?.keyRef) {
        await invoke('muse_key_delete', { keyRef: existing.endpoint.keyRef }).catch(() => {})
      }
    }

    const savedAccount: MuseAccount = {
      id,
      label,
      accessNote: input.accessNote.trim(),
      localMcpLabel: input.localMcpLabel?.trim() || undefined,
      endpoint,
      ready: input.ready,
      readinessChecks: input.readinessChecks,
      lastSeenAt: existing?.lastSeenAt,
    }

    const nextAccounts = existing
      ? get().accounts.map((acc) => (acc.id === id ? savedAccount : acc))
      : [...get().accounts, savedAccount]

    const nextRegistry: MuseRegistryState = {
      sharedFolder: get().sharedFolder,
      activeAccountId: get().activeAccountId,
      accounts: nextAccounts,
    }
    await persistRegistry(nextRegistry)
    set({ accounts: nextAccounts })
    await get().refreshKeyStatuses(nextAccounts)
    return savedAccount
  },

  deleteAccount: async (id) => {
    const state = get()
    if (state.accounts.length <= 1) {
      throw new Error('Minimal satu akun Muse harus tersisa di registry')
    }
    if (state.activeAccountId === id) {
      throw new Error('Ganti akun aktif terlebih dahulu sebelum menghapus akun ini')
    }
    const target = state.accounts.find((acc) => acc.id === id)
    if (target?.endpoint?.keyRef) {
      await invoke('muse_key_delete', { keyRef: target.endpoint.keyRef }).catch(() => {})
    }
    const nextAccounts = state.accounts.filter((acc) => acc.id !== id)
    const nextRegistry: MuseRegistryState = {
      sharedFolder: state.sharedFolder,
      activeAccountId: state.activeAccountId,
      accounts: nextAccounts,
    }
    await persistRegistry(nextRegistry)
    set({ accounts: nextAccounts })
    await get().refreshKeyStatuses(nextAccounts)
  },

  switchActiveAccount: async (targetAccountId, note) => {
    const state = get()
    const current = state.accounts.find((acc) => acc.id === state.activeAccountId)
    const target = state.accounts.find((acc) => acc.id === targetAccountId)
    if (!current || !target) {
      throw new Error('Akun sumber atau tujuan tidak ditemukan')
    }
    if (current.id === target.id) {
      throw new Error('Akun yang dipilih sudah menjadi akun aktif')
    }

    const nowIso = new Date().toISOString()
    const updatedAccounts = state.accounts.map((acc) =>
      acc.id === target.id || acc.id === current.id ? { ...acc, lastSeenAt: nowIso } : acc
    )

    const handoff = await invoke<MuseHandoffResponse>('muse_handoff_write', {
      request: {
        sharedFolder: state.sharedFolder,
        fromAccountId: current.id,
        fromAccountLabel: current.label,
        toAccountId: target.id,
        toAccountLabel: target.label,
        note: note?.trim() || null,
        accounts: updatedAccounts.map(toSharedAccountSummary),
      },
    })

    const nextRegistry: MuseRegistryState = {
      sharedFolder: state.sharedFolder,
      activeAccountId: target.id,
      accounts: updatedAccounts,
    }
    await persistRegistry(nextRegistry)
    set({
      activeAccountId: target.id,
      accounts: updatedAccounts,
      lastHandoff: handoff,
    })
    await get().refreshJobs()
    return handoff
  },

  clearLastHandoff: () => set({ lastHandoff: null }),

  refreshJobs: async () => {
    const sharedFolder = get().sharedFolder
    set({ jobsLoading: true, jobsError: null })
    try {
      const jobs = await invoke<MuseJobSnapshot[]>('muse_job_list', {
        sharedFolder,
      })
      set({ jobs, jobsLoading: false, jobsError: null })
      return jobs
    } catch (error) {
      const message = String(error)
      set({ jobsLoading: false, jobsError: message })
      return get().jobs
    }
  },

  createSharedJob: async ({ type, title, targetFolder, prompt }) => {
    const state = get()
    const active = state.accounts.find((acc) => acc.id === state.activeAccountId)
    if (!active) throw new Error('Akun aktif tidak ditemukan')
    const folderErr = validateTargetFolderPath(targetFolder)
    if (folderErr) throw new Error(folderErr)

    const nowIso = new Date().toISOString()
    const updatedAccounts = state.accounts.map((acc) =>
      acc.id === active.id ? { ...acc, lastSeenAt: nowIso } : acc
    )

    const created = await invoke<MuseJobSnapshot>('muse_job_create', {
      request: {
        sharedFolder: state.sharedFolder,
        accountId: active.id,
        accountLabel: active.label,
        type,
        title: title.trim(),
        targetFolder: targetFolder.trim(),
        prompt: prompt.trim(),
        accounts: updatedAccounts.map(toSharedAccountSummary),
      },
    })

    await persistRegistry({
      sharedFolder: state.sharedFolder,
      activeAccountId: state.activeAccountId,
      accounts: updatedAccounts,
    })
    set({ accounts: updatedAccounts })
    await get().refreshJobs()
    return created
  },

  createDeepJob: async ({ topic, purpose, depth, language, targetFolder, notes }) => {
    const state = get()
    const active = state.accounts.find((acc) => acc.id === state.activeAccountId)
    if (!active) throw new Error('Akun aktif tidak ditemukan')

    const validation = validateDeepJobForm({
      topic,
      purpose,
      depth,
      language,
      targetFolder,
      notes,
    })
    if (!validation.valid || !validation.normalized) {
      throw new Error(validation.error || 'Input Deep Generate tidak valid')
    }

    const nowIso = new Date().toISOString()
    const updatedAccounts = state.accounts.map((acc) =>
      acc.id === active.id ? { ...acc, lastSeenAt: nowIso } : acc
    )

    const created = await invoke<MuseJobSnapshot>('muse_deep_job_create', {
      request: {
        sharedFolder: state.sharedFolder,
        accountId: active.id,
        accountLabel: active.label,
        topic: validation.normalized.topic,
        purpose: validation.normalized.purpose,
        depth: validation.normalized.depth,
        language: validation.normalized.language,
        targetFolder: validation.normalized.targetFolder,
        notes: validation.normalized.notes ?? null,
        accounts: updatedAccounts.map(toSharedAccountSummary),
      },
    })

    await persistRegistry({
      sharedFolder: state.sharedFolder,
      activeAccountId: state.activeAccountId,
      accounts: updatedAccounts,
    })
    set({ accounts: updatedAccounts })
    await get().refreshJobs()
    return created
  },

  generateViaEndpoint: async ({ type, title, targetFolder, prompt }) => {
    const state = get()
    const active = state.accounts.find((acc) => acc.id === state.activeAccountId)
    if (!active) throw new Error('Akun aktif tidak ditemukan')
    if (type === 'gambar') {
      throw new Error('Jenis gambar harus melalui jalur antrean job bersama, bukan endpoint cepat')
    }
    if (!active.endpoint?.baseUrl || !active.endpoint?.model) {
      throw new Error('Akun aktif belum memiliki konfigurasi endpoint cepat')
    }
    const folderErr = validateTargetFolderPath(targetFolder)
    if (folderErr) throw new Error(folderErr)

    const nowIso = new Date().toISOString()
    const updatedAccounts = state.accounts.map((acc) =>
      acc.id === active.id ? { ...acc, lastSeenAt: nowIso } : acc
    )

    try {
      const result = await invoke<MuseJobImportResponse>('muse_endpoint_generate', {
        request: {
          sharedFolder: state.sharedFolder,
          accountId: active.id,
          accountLabel: active.label,
          baseUrl: active.endpoint.baseUrl,
          model: active.endpoint.model,
          keyRef: active.endpoint.keyRef,
          type,
          title: title.trim(),
          targetFolder: targetFolder.trim(),
          prompt: prompt.trim(),
          accounts: updatedAccounts.map(toSharedAccountSummary),
        },
      })
      await persistRegistry({
        sharedFolder: state.sharedFolder,
        activeAccountId: state.activeAccountId,
        accounts: updatedAccounts,
      })
      set({ accounts: updatedAccounts })
      await get().refreshJobs()
      return result
    } catch (error) {
      await get().refreshJobs()
      throw error
    }
  },

  releaseJobClaim: async (jobId, note) => {
    const state = get()
    const active = state.accounts.find((acc) => acc.id === state.activeAccountId)
    const updated = await invoke<MuseJobSnapshot>('muse_job_release_claim', {
      request: {
        sharedFolder: state.sharedFolder,
        jobId,
        actorAccountId: active?.id || state.activeAccountId,
        actorAccountLabel: active?.label || state.activeAccountId,
        note: note?.trim() || null,
      },
    })
    await get().refreshJobs()
    return updated
  },

  importJobResult: async (jobId) => {
    const state = get()
    const active = state.accounts.find((acc) => acc.id === state.activeAccountId)
    const response = await invoke<MuseJobImportResponse>('muse_job_import', {
      request: {
        sharedFolder: state.sharedFolder,
        jobId,
        activeAccountId: active?.id || state.activeAccountId,
        activeAccountLabel: active?.label || state.activeAccountId,
      },
    })
    await get().refreshJobs()
    return response
  },

  importDeepPackage: async (jobId) => {
    const state = get()
    const active = state.accounts.find((acc) => acc.id === state.activeAccountId)
    const response = await invoke<MusePackageImportResponse>('muse_package_import', {
      request: {
        sharedFolder: state.sharedFolder,
        jobId,
        activeAccountId: active?.id || state.activeAccountId,
        activeAccountLabel: active?.label || state.activeAccountId,
      },
    })

    if (response.canvasItems && response.canvasItems.length > 0) {
      const validTypes: readonly CanvasProjectType[] = [
        'blank',
        'flowchart',
        'mindmap',
        'timeline',
        'quadrant',
        'kanban',
        'swot',
      ]
      for (const item of response.canvasItems) {
        try {
          const doc = normalizeCanvasDocument(item.document)
          const canvasType: CanvasProjectType = validTypes.includes(
            item.canvasType as CanvasProjectType
          )
            ? (item.canvasType as CanvasProjectType)
            : 'blank'
          await useCanvasStore.getState().createProjectFromDocument(doc, item.title, canvasType)
        } catch (error) {
          console.error('Failed to register imported Muse canvas project:', error)
        }
      }
    }

    await get().refreshJobs()
    return response
  },

  testAccountEndpoint: async (baseUrl, keyRef) => {
    return await invoke<MuseEndpointTestResponse>('muse_endpoint_test', {
      request: {
        baseUrl: baseUrl.trim(),
        keyRef: keyRef?.trim() || null,
      },
    })
  },
}))
