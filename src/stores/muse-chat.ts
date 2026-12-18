import { invoke } from '@tauri-apps/api/core'
import { Store } from '@tauri-apps/plugin-store'
import { create } from 'zustand'
import { toSharedAccountSummary, type MuseJobSnapshot } from '@/lib/muse-continuity'
import {
  MUSE_CHATBAR_ENABLED_STORE_KEY,
  normalizeChatHistory,
  normalizeChatList,
  validateChatId,
  validateChatPrompt,
  validateChatSelection,
  type MuseChatDeleteResponse,
  type MuseChatJobContext,
  type MuseChatMessage,
  type MuseChatMeta,
  type MuseChatPollResponse,
  type MuseChatSaveArticleResponse,
  type MuseChatSendResponse,
} from '@/lib/muse-chat'
import { useMuseStore } from '@/stores/muse'

function readInitialChatbarEnabled(): boolean {
  if (typeof window === 'undefined') return true
  const raw = window.localStorage.getItem(MUSE_CHATBAR_ENABLED_STORE_KEY)
  if (raw === 'false') return false
  return true
}

function getActiveMuseContext() {
  const muse = useMuseStore.getState()
  const active =
    muse.accounts.find((acc) => acc.id === muse.activeAccountId) ?? muse.accounts[0]
  return {
    sharedFolder: muse.sharedFolder,
    activeAccountId: active?.id || muse.activeAccountId || 'muse-utama',
    activeAccountLabel: active?.label || active?.id || 'Muse utama',
    accounts: muse.accounts.map(toSharedAccountSummary),
  }
}

interface MuseChatStoreState {
  museChatbarEnabled: boolean
  preferenceLoaded: boolean
  chats: MuseChatMeta[]
  chatsLoading: boolean
  activeChatId: string | null
  messages: MuseChatMessage[]
  jobs: MuseJobSnapshot[]
  polling: boolean
  sending: boolean
  error: string | null
  importErrors: string[]
  pendingChatJobsCount: number
  activeChatJobsCount: number

  loadChatbarPreference: () => Promise<void>
  setMuseChatbarEnabled: (enabled: boolean) => Promise<void>
  loadChats: () => Promise<MuseChatMeta[]>
  selectChat: (chatId: string) => Promise<void>
  createChat: (title?: string) => Promise<MuseChatMeta>
  sendMessage: (params: {
    prompt: string
    context?: MuseChatJobContext
  }) => Promise<MuseChatSendResponse>
  pollActiveChat: (chatIdOverride?: string) => Promise<MuseChatPollResponse | null>
  deleteChat: (chatId: string) => Promise<MuseChatDeleteResponse>
  saveReplyAsArticle: (params: {
    title: string
    markdown: string
    targetFolder: string
  }) => Promise<MuseChatSaveArticleResponse>
  clearError: () => void
}

export const useMuseChatStore = create<MuseChatStoreState>((set, get) => ({
  museChatbarEnabled: readInitialChatbarEnabled(),
  preferenceLoaded: false,
  chats: [],
  chatsLoading: false,
  activeChatId: null,
  messages: [],
  jobs: [],
  polling: false,
  sending: false,
  error: null,
  importErrors: [],
  pendingChatJobsCount: 0,
  activeChatJobsCount: 0,

  clearError: () => set({ error: null }),

  loadChatbarPreference: async () => {
    try {
      const store = await Store.load('store.json')
      const stored = await store.get<boolean>(MUSE_CHATBAR_ENABLED_STORE_KEY)
      const enabled = typeof stored === 'boolean' ? stored : true
      if (stored === null || stored === undefined) {
        await store.set(MUSE_CHATBAR_ENABLED_STORE_KEY, true)
        await store.save()
      }
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(MUSE_CHATBAR_ENABLED_STORE_KEY, String(enabled))
      }
      set({ museChatbarEnabled: enabled, preferenceLoaded: true })
    } catch (error) {
      console.error('Failed to load museChatbarEnabled preference:', error)
      set({ preferenceLoaded: true })
    }
  },

  setMuseChatbarEnabled: async (enabled: boolean) => {
    set({ museChatbarEnabled: enabled, preferenceLoaded: true })
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(MUSE_CHATBAR_ENABLED_STORE_KEY, String(enabled))
    }
    try {
      const store = await Store.load('store.json')
      await store.set(MUSE_CHATBAR_ENABLED_STORE_KEY, enabled)
      await store.save()
    } catch (error) {
      console.error('Failed to persist museChatbarEnabled preference:', error)
    }
  },

  loadChats: async () => {
    const muse = useMuseStore.getState()
    if (!muse.loaded) {
      await muse.loadRegistry()
    }
    const ctx = getActiveMuseContext()
    set({ chatsLoading: true, error: null })
    try {
      const rawChats = await invoke<MuseChatMeta[]>('muse_chat_list', {
        request: {
          sharedFolder: ctx.sharedFolder,
          activeAccountId: ctx.activeAccountId,
          activeAccountLabel: ctx.activeAccountLabel,
        },
      })
      const chats = normalizeChatList(rawChats).filter((chat) => !chat.archived)
      const currentActiveId = get().activeChatId
      const nextActiveId =
        currentActiveId && chats.some((chat) => chat.id === currentActiveId)
          ? currentActiveId
          : chats[0]?.id ?? null

      set({
        chats,
        chatsLoading: false,
        activeChatId: nextActiveId,
        ...(nextActiveId === null
          ? {
              messages: [],
              jobs: [],
              importErrors: [],
              pendingChatJobsCount: 0,
              activeChatJobsCount: 0,
            }
          : {}),
      })

      if (nextActiveId) {
        await get().pollActiveChat(nextActiveId)
      }
      return chats
    } catch (error) {
      const message = String(error)
      set({ chatsLoading: false, error: message })
      return get().chats
    }
  },

  selectChat: async (chatId: string) => {
    const idErr = validateChatId(chatId)
    if (idErr) {
      set({ error: idErr })
      return
    }
    set({
      activeChatId: chatId,
      messages: [],
      jobs: [],
      importErrors: [],
      error: null,
    })
    await get().pollActiveChat(chatId)
  },

  createChat: async (title?: string) => {
    const muse = useMuseStore.getState()
    if (!muse.loaded) {
      await muse.loadRegistry()
    }
    const ctx = getActiveMuseContext()
    const created = await invoke<MuseChatMeta>('muse_chat_create', {
      request: {
        sharedFolder: ctx.sharedFolder,
        activeAccountId: ctx.activeAccountId,
        activeAccountLabel: ctx.activeAccountLabel,
        title: title?.trim() || null,
        accounts: ctx.accounts,
      },
    })
    set((state) => ({
      chats: [created, ...state.chats.filter((chat) => chat.id !== created.id)],
      activeChatId: created.id,
      messages: [],
      jobs: [],
      importErrors: [],
      error: null,
    }))
    return created
  },

  sendMessage: async ({ prompt, context }) => {
    const promptError = validateChatPrompt(prompt)
    if (promptError) {
      throw new Error(promptError)
    }
    if (context?.selectionText) {
      const selError = validateChatSelection(context.selectionText)
      if (selError) {
        throw new Error(selError)
      }
    }

    const muse = useMuseStore.getState()
    if (!muse.loaded) {
      await muse.loadRegistry()
    }

    set({ sending: true, error: null })
    try {
      let chatId = get().activeChatId
      if (!chatId) {
        const created = await get().createChat()
        chatId = created.id
      }

      const ctx = getActiveMuseContext()
      const response = await invoke<MuseChatSendResponse>('muse_chat_send', {
        request: {
          sharedFolder: ctx.sharedFolder,
          activeAccountId: ctx.activeAccountId,
          activeAccountLabel: ctx.activeAccountLabel,
          chatId,
          prompt: prompt.trim(),
          context: context ?? null,
          accounts: ctx.accounts,
        },
      })

      set((state) => {
        const nextMessages = normalizeChatHistory([
          ...state.messages.filter((m) => m.messageId !== response.message.messageId),
          response.message,
        ])
        const nextJobs = [
          ...state.jobs.filter((j) => j.id !== response.job.id),
          response.job,
        ]
        const nextChats = [
          response.chat,
          ...state.chats.filter((c) => c.id !== response.chat.id),
        ]
        return {
          chats: nextChats,
          activeChatId: response.chat.id,
          messages: nextMessages,
          jobs: nextJobs,
          sending: false,
          pendingChatJobsCount: Math.max(state.pendingChatJobsCount + 1, 1),
        }
      })

      void useMuseStore.getState().refreshJobs()
      return response
    } catch (error) {
      set({ sending: false, error: String(error) })
      throw error
    }
  },

  pollActiveChat: async (chatIdOverride?: string) => {
    const targetChatId = chatIdOverride ?? get().activeChatId
    if (!targetChatId) return null

    const muse = useMuseStore.getState()
    if (!muse.loaded) {
      await muse.loadRegistry()
    }
    const ctx = getActiveMuseContext()
    set({ polling: true })
    try {
      const response = await invoke<MuseChatPollResponse>('muse_chat_poll', {
        request: {
          sharedFolder: ctx.sharedFolder,
          activeAccountId: ctx.activeAccountId,
          activeAccountLabel: ctx.activeAccountLabel,
          chatId: targetChatId,
        },
      })

      if (get().activeChatId !== targetChatId) {
        set({ polling: false })
        return response
      }

      const safeMessages = normalizeChatHistory(response.messages)
      set((state) => ({
        polling: false,
        messages: safeMessages,
        jobs: response.jobs,
        importErrors: response.importErrors,
        pendingChatJobsCount: response.pendingChatJobsCount,
        activeChatJobsCount: response.activeChatJobsCount,
        chats: state.chats.some((c) => c.id === response.chat.id)
          ? state.chats.map((c) => (c.id === response.chat.id ? response.chat : c))
          : [response.chat, ...state.chats],
        error: null,
      }))

      if (response.importedMessageIds.length > 0) {
        void useMuseStore.getState().refreshJobs()
      }

      return response
    } catch (error) {
      set({ polling: false, error: String(error) })
      return null
    }
  },

  deleteChat: async (chatId: string) => {
    const ctx = getActiveMuseContext()
    const response = await invoke<MuseChatDeleteResponse>('muse_chat_delete', {
      request: {
        sharedFolder: ctx.sharedFolder,
        activeAccountId: ctx.activeAccountId,
        activeAccountLabel: ctx.activeAccountLabel,
        chatId,
      },
    })

    const remaining = get().chats.filter((chat) => chat.id !== chatId)
    const nextActiveId =
      get().activeChatId === chatId ? (remaining[0]?.id ?? null) : get().activeChatId

    set({
      chats: remaining,
      activeChatId: nextActiveId,
      ...(nextActiveId !== get().activeChatId
        ? {
            messages: [],
            jobs: [],
            importErrors: [],
          }
        : {}),
      error: null,
    })

    if (nextActiveId) {
      await get().pollActiveChat(nextActiveId)
    }
    return response
  },

  saveReplyAsArticle: async ({ title, markdown, targetFolder }) => {
    const ctx = getActiveMuseContext()
    return await invoke<MuseChatSaveArticleResponse>('muse_chat_save_article', {
      request: {
        sharedFolder: ctx.sharedFolder,
        activeAccountId: ctx.activeAccountId,
        activeAccountLabel: ctx.activeAccountLabel,
        title,
        markdown,
        targetFolder,
      },
    })
  },
}))
