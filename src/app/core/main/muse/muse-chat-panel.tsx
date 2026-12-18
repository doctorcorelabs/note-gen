'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { useTranslations } from 'next-intl'
import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  FilePlus2,
  FileText,
  FolderOpen,
  History,
  Layers,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  Quote,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Sparkles,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { StreamdownRenderer } from '@/components/markdown/streamdown-renderer'
import { useToast } from '@/hooks/use-toast'
import { getCurrentEditorWorkspaceRoot } from '@/lib/editor-deactivation'
import emitter from '@/lib/emitter'
import {
  buildDeepJobParamsFromText,
  extractTitleFromMarkdown,
  isLongMuseReply,
  MUSE_CHAT_POLL_INTERVAL_MS,
  resolveMessageJobStatus,
  shouldPollMuseChat,
  validateChatPrompt,
  validateChatSelection,
  type MuseChatJobContext,
  type MuseChatMessage,
  type MuseChatMode,
} from '@/lib/muse-chat'
import { DEFAULT_MUSE_TARGET_FOLDER } from '@/lib/muse-continuity'
import { openImportedMuseArticle } from '@/lib/muse-open-article'
import { normalizeRelativePath } from '@/lib/path'
import { isAbsoluteFsPath, toWorkspaceRelativePath } from '@/lib/workspace'
import useArticleStore from '@/stores/article'
import useChatStore from '@/stores/chat'
import { useMuseStore } from '@/stores/muse'
import { useMuseChatStore } from '@/stores/muse-chat'
import { useSidebarStore } from '@/stores/sidebar'
import { MuseAccountDialog } from './muse-account-dialog'
import { MuseHandoffDialog } from './muse-handoff-dialog'

const VIRTUAL_TAB_PREFIX = /^(?:blank|record|canvas|plugin|browser):\/\//

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function getPathBaseName(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const segments = normalized.split('/').filter(Boolean)
  return segments[segments.length - 1] || path
}

function getParentFolder(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath)
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash <= 0) return ''
  return normalized.slice(0, lastSlash)
}

export function MuseChatPanel() {
  const t = useTranslations('museChat')
  const { toast } = useToast()

  const rightSidebarVisible = useSidebarStore((state) => state.rightSidebarVisible)

  const sharedFolder = useMuseStore((state) => state.sharedFolder)
  const activeAccountId = useMuseStore((state) => state.activeAccountId)
  const accounts = useMuseStore((state) => state.accounts)
  const museLoaded = useMuseStore((state) => state.loaded)
  const loadRegistry = useMuseStore((state) => state.loadRegistry)
  const saveAccount = useMuseStore((state) => state.saveAccount)
  const switchActiveAccount = useMuseStore((state) => state.switchActiveAccount)
  const createDeepJob = useMuseStore((state) => state.createDeepJob)
  const testAccountEndpoint = useMuseStore((state) => state.testAccountEndpoint)

  const chats = useMuseChatStore((state) => state.chats)
  const chatsLoading = useMuseChatStore((state) => state.chatsLoading)
  const activeChatId = useMuseChatStore((state) => state.activeChatId)
  const messages = useMuseChatStore((state) => state.messages)
  const jobs = useMuseChatStore((state) => state.jobs)
  const polling = useMuseChatStore((state) => state.polling)
  const sending = useMuseChatStore((state) => state.sending)
  const error = useMuseChatStore((state) => state.error)
  const importErrors = useMuseChatStore((state) => state.importErrors)
  const pendingChatJobsCount = useMuseChatStore((state) => state.pendingChatJobsCount)
  const activeChatJobsCount = useMuseChatStore((state) => state.activeChatJobsCount)
  const setMuseChatbarEnabled = useMuseChatStore((state) => state.setMuseChatbarEnabled)
  const loadChats = useMuseChatStore((state) => state.loadChats)
  const selectChat = useMuseChatStore((state) => state.selectChat)
  const createChat = useMuseChatStore((state) => state.createChat)
  const sendMessage = useMuseChatStore((state) => state.sendMessage)
  const pollActiveChat = useMuseChatStore((state) => state.pollActiveChat)
  const deleteChat = useMuseChatStore((state) => state.deleteChat)
  const saveReplyAsArticle = useMuseChatStore((state) => state.saveReplyAsArticle)

  const activeFilePath = useArticleStore((state) => state.activeFilePath)
  const openTabs = useArticleStore((state) => state.openTabs)
  const activeTabId = useArticleStore((state) => state.activeTabId)
  const editorSelectionQuote = useChatStore((state) => state.editorSelectionQuote)

  const [mode, setMode] = useState<MuseChatMode>('ask')
  const [input, setInput] = useState('')
  const [submittingDeep, setSubmittingDeep] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [deletingChat, setDeletingChat] = useState(false)
  const [handoffDialogOpen, setHandoffDialogOpen] = useState(false)
  const [accountDialogOpen, setAccountDialogOpen] = useState(false)

  const [workspaceFolder, setWorkspaceFolder] = useState('')
  const [normalizedArticlePath, setNormalizedArticlePath] = useState('')
  const [articleChipDismissed, setArticleChipDismissed] = useState(false)
  const [selectionChipDismissed, setSelectionChipDismissed] = useState(false)
  const [workspaceChipDismissed, setWorkspaceChipDismissed] = useState(false)

  const [expandedReplyIds, setExpandedReplyIds] = useState<Record<string, boolean>>({})
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const messagesEndRef = useRef<HTMLDivElement | null>(null)
  const lastMessageCountRef = useRef(0)

  const activeAccount = useMemo(
    () => accounts.find((acc) => acc.id === activeAccountId) ?? accounts[0],
    [accounts, activeAccountId]
  )

  const activeChat = useMemo(
    () => chats.find((chat) => chat.id === activeChatId) ?? null,
    [chats, activeChatId]
  )

  const activeFileTabPath = useMemo(() => {
    const activeTab = openTabs.find((tab) => tab.id === activeTabId)
    if (activeTab) {
      const isFileKind = activeTab.kind === undefined || activeTab.kind === 'file'
      if (!isFileKind || activeTab.isFolder || VIRTUAL_TAB_PREFIX.test(activeTab.path)) {
        return ''
      }
      return activeFilePath.trim() || activeTab.path.trim()
    }
    if (!activeFilePath || VIRTUAL_TAB_PREFIX.test(activeFilePath)) {
      return ''
    }
    return activeFilePath.trim()
  }, [activeFilePath, openTabs, activeTabId])

  useEffect(() => {
    let cancelled = false
    const syncWorkspaceContext = async () => {
      try {
        const root = await getCurrentEditorWorkspaceRoot()
        if (!cancelled) {
          setWorkspaceFolder(root)
        }
      } catch {
        if (!cancelled) {
          setWorkspaceFolder('')
        }
      }

      if (!activeFileTabPath) {
        if (!cancelled) {
          setNormalizedArticlePath('')
        }
        return
      }

      try {
        const rel = isAbsoluteFsPath(activeFileTabPath)
          ? await toWorkspaceRelativePath(activeFileTabPath)
          : normalizeRelativePath(activeFileTabPath)
        if (!cancelled) {
          setNormalizedArticlePath(isAbsoluteFsPath(rel) ? '' : rel)
        }
      } catch {
        if (!cancelled) {
          setNormalizedArticlePath('')
        }
      }
    }
    void syncWorkspaceContext()
    return () => {
      cancelled = true
    }
  }, [activeFileTabPath])

  useEffect(() => {
    setArticleChipDismissed(false)
  }, [normalizedArticlePath])

  const selectionIdentity = editorSelectionQuote
    ? `${editorSelectionQuote.articlePath}:${editorSelectionQuote.from}:${editorSelectionQuote.to}:${editorSelectionQuote.selectionToken ?? ''}`
    : ''

  useEffect(() => {
    setSelectionChipDismissed(false)
  }, [selectionIdentity])

  useEffect(() => {
    if (!museLoaded) {
      void loadRegistry()
    }
  }, [museLoaded, loadRegistry])

  useEffect(() => {
    if (!museLoaded) return
    void loadChats()
  }, [museLoaded, sharedFolder, loadChats])

  const pollingActive = useMemo(() => {
    if (!rightSidebarVisible || !activeChatId) return false
    return shouldPollMuseChat(rightSidebarVisible, jobs) || pendingChatJobsCount > 0
  }, [rightSidebarVisible, activeChatId, jobs, pendingChatJobsCount])

  useEffect(() => {
    if (!rightSidebarVisible || !activeChatId || !museLoaded) return
    void pollActiveChat(activeChatId)
  }, [rightSidebarVisible, activeChatId, museLoaded, pollActiveChat])

  useEffect(() => {
    if (!pollingActive || !activeChatId) return
    const timer = window.setInterval(() => {
      void pollActiveChat(activeChatId).then((res) => {
        if (res && res.importedMessageIds.length > 0) {
          toast({
            title: t('toast.replyImportedTitle'),
            description: t('toast.replyImportedDesc', {
              count: res.importedMessageIds.length,
            }),
          })
        }
      })
    }, MUSE_CHAT_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [pollingActive, activeChatId, pollActiveChat, toast, t])

  useEffect(() => {
    if (messages.length > lastMessageCountRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
    lastMessageCountRef.current = messages.length
  }, [messages.length])

  const attachedArticlePath =
    !articleChipDismissed && normalizedArticlePath ? normalizedArticlePath : ''
  const attachedSelectionText =
    !selectionChipDismissed && editorSelectionQuote?.fullContent?.trim()
      ? editorSelectionQuote.fullContent
      : ''
  const attachedWorkspaceFolder =
    !workspaceChipDismissed && workspaceFolder ? workspaceFolder : ''

  const hasDismissedAvailableContext =
    (articleChipDismissed && Boolean(normalizedArticlePath)) ||
    (selectionChipDismissed && Boolean(editorSelectionQuote?.fullContent?.trim())) ||
    (workspaceChipDismissed && Boolean(workspaceFolder))

  const buildOutgoingContext = useCallback((): MuseChatJobContext | undefined => {
    const context: MuseChatJobContext = {}
    if (attachedArticlePath) {
      context.articlePath = attachedArticlePath
    }
    if (attachedSelectionText) {
      context.selectionText = attachedSelectionText
    }
    if (attachedWorkspaceFolder) {
      context.workspaceFolder = attachedWorkspaceFolder
    }
    if (!context.articlePath && !context.selectionText && !context.workspaceFolder) {
      return undefined
    }
    return context
  }, [attachedArticlePath, attachedSelectionText, attachedWorkspaceFolder])

  const handleSubmit = async () => {
    const text = input.trim()
    if (!text) return

    if (mode === 'deep') {
      const deepParams = buildDeepJobParamsFromText(text, activeChat?.title)
      const targetFolder = attachedArticlePath
        ? getParentFolder(attachedArticlePath) || DEFAULT_MUSE_TARGET_FOLDER
        : DEFAULT_MUSE_TARGET_FOLDER
      setSubmittingDeep(true)
      try {
        const created = await createDeepJob({
          topic: deepParams.topic,
          purpose: 'umum',
          depth: 'standar',
          language: 'id',
          targetFolder,
          notes: deepParams.notes,
        })
        setInput('')
        toast({
          title: t('toast.deepCreatedTitle'),
          description: t('toast.deepCreatedDesc', { id: created.id }),
        })
      } catch (err) {
        toast({
          title: t('toast.deepFailedTitle'),
          description: String(err),
          variant: 'destructive',
        })
      } finally {
        setSubmittingDeep(false)
      }
      return
    }

    const promptErr = validateChatPrompt(text)
    if (promptErr) {
      toast({
        title: t('toast.sendFailedTitle'),
        description: promptErr,
        variant: 'destructive',
      })
      return
    }

    const context = buildOutgoingContext()
    if (context?.selectionText) {
      const selErr = validateChatSelection(context.selectionText)
      if (selErr) {
        toast({
          title: t('toast.sendFailedTitle'),
          description: selErr,
          variant: 'destructive',
        })
        return
      }
    }

    try {
      const response = await sendMessage({ prompt: text, context })
      setInput('')
      toast({
        title: t('toast.sentTitle'),
        description: t('toast.sentDesc', { id: response.job.id }),
      })
    } catch (err) {
      toast({
        title: t('toast.sendFailedTitle'),
        description: String(err),
        variant: 'destructive',
      })
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return
    if (event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (sending || submittingDeep) return
    void handleSubmit()
  }

  const handleQuickStart = (promptText: string, nextMode: MuseChatMode) => {
    setMode(nextMode)
    setInput(promptText)
    textareaRef.current?.focus()
  }

  const handleNewChat = async () => {
    try {
      await createChat()
      setHistoryOpen(false)
      textareaRef.current?.focus()
    } catch (err) {
      toast({
        title: t('toast.sendFailedTitle'),
        description: String(err),
        variant: 'destructive',
      })
    }
  }

  const handleDeleteCurrentChat = async () => {
    if (!activeChat) return
    setDeletingChat(true)
    try {
      await deleteChat(activeChat.id)
      setDeleteDialogOpen(false)
      toast({
        title: t('history.deletedTitle'),
      })
    } catch (err) {
      toast({
        title: t('history.deleteFailedTitle'),
        description: String(err),
        variant: 'destructive',
      })
    } finally {
      setDeletingChat(false)
    }
  }

  const handleSaveToActiveArticle = async (message: MuseChatMessage) => {
    if (!activeFileTabPath) {
      toast({
        title: t('toast.noActiveArticleTitle'),
        description: t('toast.noActiveArticleDesc'),
        variant: 'destructive',
      })
      return
    }

    const actionKey = `save-active:${message.messageId}`
    setBusyActionId(actionKey)
    try {
      const articleState = useArticleStore.getState()
      const targetPath = articleState.activeFilePath || activeFileTabPath
      await articleState.flushPendingArticleSave(targetPath)

      const applyAppend = async (): Promise<boolean> => {
        const latest = useArticleStore.getState()
        if (latest.activeFilePath !== targetPath) {
          return false
        }
        const base = latest.currentArticle || ''
        const nextContent =
          base.trim().length > 0
            ? `${base.replace(/\s+$/, '')}\n\n${message.contentMarkdown}`
            : message.contentMarkdown
        if (latest.justPulledFile) {
          latest.setJustPulledFile(false)
        }
        latest.setCurrentArticle(nextContent)
        emitter.emit('external-content-update', nextContent)
        await latest.saveCurrentArticle(nextContent, targetPath)
        return true
      }

      const committed =
        typeof articleState.runPathWriteTransaction === 'function'
          ? await articleState.runPathWriteTransaction(targetPath, applyAppend)
          : await applyAppend()

      if (committed) {
        await useArticleStore.getState().flushPendingArticleSave(targetPath)
        toast({
          title: t('toast.savedActiveTitle'),
          description: t('toast.savedActiveDesc', { path: targetPath }),
        })
      }
    } catch (err) {
      toast({
        title: t('toast.saveActiveFailedTitle'),
        description: String(err),
        variant: 'destructive',
      })
    } finally {
      setBusyActionId(null)
    }
  }

  const handleCreateNewArticle = async (message: MuseChatMessage) => {
    const actionKey = `new-article:${message.messageId}`
    setBusyActionId(actionKey)
    try {
      const title = extractTitleFromMarkdown(
        message.contentMarkdown,
        activeChat?.title || 'Muse Note'
      )
      const targetFolder = normalizedArticlePath
        ? getParentFolder(normalizedArticlePath) || DEFAULT_MUSE_TARGET_FOLDER
        : DEFAULT_MUSE_TARGET_FOLDER
      const saved = await saveReplyAsArticle({
        title,
        markdown: message.contentMarkdown,
        targetFolder,
      })
      await openImportedMuseArticle(saved.articleRelativePath)
      toast({
        title: t('toast.createdArticleTitle'),
        description: t('toast.createdArticleDesc', { path: saved.articleRelativePath }),
      })
    } catch (err) {
      toast({
        title: t('toast.createArticleFailedTitle'),
        description: String(err),
        variant: 'destructive',
      })
    } finally {
      setBusyActionId(null)
    }
  }

  const handleCopyReply = async (message: MuseChatMessage) => {
    try {
      await writeText(message.contentMarkdown)
      setCopiedMessageId(message.messageId)
      window.setTimeout(() => {
        setCopiedMessageId((prev) => (prev === message.messageId ? null : prev))
      }, 1800)
      toast({
        title: t('toast.copiedTitle'),
      })
    } catch (err) {
      toast({
        title: t('toast.copyFailedTitle'),
        description: String(err),
        variant: 'destructive',
      })
    }
  }

  const handleReplyToDeepGenerate = async (message: MuseChatMessage) => {
    const actionKey = `to-deep:${message.messageId}`
    setBusyActionId(actionKey)
    try {
      const deepParams = buildDeepJobParamsFromText(
        message.contentMarkdown,
        activeChat?.title || 'Muse Deep Topic'
      )
      const targetFolder = normalizedArticlePath
        ? getParentFolder(normalizedArticlePath) || DEFAULT_MUSE_TARGET_FOLDER
        : DEFAULT_MUSE_TARGET_FOLDER
      const created = await createDeepJob({
        topic: deepParams.topic,
        purpose: 'umum',
        depth: 'standar',
        language: 'id',
        targetFolder,
        notes: deepParams.notes,
      })
      toast({
        title: t('toast.deepCreatedTitle'),
        description: t('toast.deepCreatedDesc', { id: created.id }),
      })
    } catch (err) {
      toast({
        title: t('toast.deepFailedTitle'),
        description: String(err),
        variant: 'destructive',
      })
    } finally {
      setBusyActionId(null)
    }
  }

  const handleManualRefresh = async () => {
    await loadChats()
    if (activeChatId) {
      const res = await pollActiveChat(activeChatId)
      if (res && res.importedMessageIds.length > 0) {
        toast({
          title: t('toast.replyImportedTitle'),
          description: t('toast.replyImportedDesc', {
            count: res.importedMessageIds.length,
          }),
        })
      }
    }
  }

  const queueStatusLabel =
    activeChatJobsCount > 0
      ? t('header.queueRunning', { count: activeChatJobsCount })
      : pendingChatJobsCount > 0
        ? t('header.queuePending', { count: pendingChatJobsCount })
        : t('header.queueIdle')

  const selectionLineLabel = editorSelectionQuote
    ? editorSelectionQuote.startLine === editorSelectionQuote.endLine
      ? `L${editorSelectionQuote.startLine}`
      : `L${editorSelectionQuote.startLine}-L${editorSelectionQuote.endLine}`
    : ''

  return (
    <TooltipProvider delayDuration={200}>
      <div
        id="muse-chat-panel"
        className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background text-xs"
      >
        <header className="shrink-0 space-y-1.5 border-b px-2.5 py-2">
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <Sparkles className="size-3.5 shrink-0 text-primary" />
              <span className="truncate font-semibold">{t('title')}</span>
              <Badge
                variant={pendingChatJobsCount > 0 ? 'secondary' : 'outline'}
                className="h-4 shrink-0 px-1.5 text-[10px]"
              >
                {queueStatusLabel}
              </Badge>
              {pollingActive ? (
                <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px]">
                  {t('header.pollingBadge')}
                </Badge>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6"
                    disabled={polling || chatsLoading}
                    aria-label={t('header.refresh')}
                    onClick={() => void handleManualRefresh()}
                  >
                    <RefreshCw
                      className={`size-3.5 ${polling || chatsLoading ? 'animate-spin' : ''}`}
                    />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('header.refresh')}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6"
                    aria-label={t('header.newChat')}
                    onClick={() => void handleNewChat()}
                  >
                    <MessageSquarePlus className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('header.newChat')}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6"
                    aria-label={t('header.switchToBuiltin')}
                    onClick={() => void setMuseChatbarEnabled(false)}
                  >
                    <MessageSquare className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('header.switchToBuiltin')}</TooltipContent>
              </Tooltip>
            </div>
          </div>

          <div className="flex items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1">
              <Badge variant="outline" className="h-5 max-w-[165px] truncate px-1.5 text-[10px]">
                {t('header.activeAccount', {
                  account: activeAccount?.label || activeAccountId,
                })}
              </Badge>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-5 shrink-0 px-1.5 text-[10px]"
                onClick={() => setHandoffDialogOpen(true)}
              >
                <ArrowRightLeft className="mr-1 size-3" />
                {t('header.switchAccount')}
              </Button>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-5 max-w-[130px] gap-1 px-1.5 text-[10px]"
                  >
                    <History className="size-3 shrink-0" />
                    <span className="truncate">{activeChat?.title || t('header.history')}</span>
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-64 p-2">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-xs font-semibold">{t('header.history')}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-[11px]"
                      onClick={() => void handleNewChat()}
                    >
                      <MessageSquarePlus className="mr-1 size-3" />
                      {t('header.newChat')}
                    </Button>
                  </div>
                  {chats.length === 0 ? (
                    <div className="rounded border border-dashed p-3 text-center text-[11px] text-muted-foreground">
                      {t('history.empty')}
                    </div>
                  ) : (
                    <div className="max-h-64 space-y-1 overflow-y-auto">
                      {chats.map((chat) => {
                        const selected = chat.id === activeChatId
                        return (
                          <button
                            key={chat.id}
                            type="button"
                            className={`flex w-full flex-col rounded px-2 py-1.5 text-left transition-colors ${
                              selected
                                ? 'bg-accent text-accent-foreground'
                                : 'hover:bg-muted/60'
                            }`}
                            onClick={() => {
                              setHistoryOpen(false)
                              void selectChat(chat.id)
                            }}
                          >
                            <span className="truncate text-[11px] font-medium">{chat.title}</span>
                            <span className="text-[10px] text-muted-foreground">
                              {t('history.messagesCount', { count: chat.messageCount })}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </PopoverContent>
              </Popover>

              {activeChat ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="size-5 text-muted-foreground hover:text-destructive"
                      aria-label={t('header.deleteChat')}
                      onClick={() => setDeleteDialogOpen(true)}
                    >
                      <Trash2 className="size-3" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{t('header.deleteChat')}</TooltipContent>
                </Tooltip>
              ) : null}
            </div>
          </div>
        </header>

        {error ? (
          <div className="mx-2.5 mt-2 shrink-0 rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
            {error}
          </div>
        ) : null}

        {importErrors.length > 0 ? (
          <div className="mx-2.5 mt-2 shrink-0 space-y-0.5 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
            <div className="font-medium">{t('toast.importWarningTitle')}</div>
            {importErrors.map((item, idx) => (
              <div key={idx} className="break-words text-[10px]">
                {item}
              </div>
            ))}
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-3">
          {messages.length === 0 ? (
            <div className="flex h-full flex-col justify-center space-y-4 px-1">
              <div className="space-y-1.5 rounded-lg border border-dashed bg-muted/20 p-3">
                <div className="flex items-center gap-1.5 text-sm font-semibold">
                  <Sparkles className="size-4 text-primary" />
                  <span>{t('empty.title')}</span>
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {t('empty.description')}
                </p>
              </div>

              <div className="space-y-1.5">
                <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t('empty.quickStartLabel')}
                </div>
                <div className="flex flex-col gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-auto justify-start whitespace-normal px-2.5 py-2 text-left text-[11px]"
                    onClick={() => handleQuickStart(t('quickStart.writeNotesPrompt'), 'ask')}
                  >
                    <FileText className="mr-2 size-3.5 shrink-0 text-muted-foreground" />
                    {t('quickStart.writeNotes')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-auto justify-start whitespace-normal px-2.5 py-2 text-left text-[11px]"
                    onClick={() => handleQuickStart(t('quickStart.summarizeArticlePrompt'), 'ask')}
                  >
                    <Sparkles className="mr-2 size-3.5 shrink-0 text-muted-foreground" />
                    {t('quickStart.summarizeArticle')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-auto justify-start whitespace-normal px-2.5 py-2 text-left text-[11px]"
                    onClick={() => handleQuickStart(t('quickStart.deepGeneratePrompt'), 'deep')}
                  >
                    <Layers className="mr-2 size-3.5 shrink-0 text-muted-foreground" />
                    {t('quickStart.deepGenerate')}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {messages.map((message) => {
                if (message.role === 'user') {
                  const jobStatus = resolveMessageJobStatus(message, jobs, messages)
                  return (
                    <div key={message.messageId} className="space-y-1">
                      <div className="ml-6 rounded-lg border bg-primary/10 px-3 py-2">
                        <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                          <span className="font-medium text-foreground">{t('bubble.you')}</span>
                          <span>{formatShortTime(message.at)}</span>
                        </div>
                        <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                          {message.contentMarkdown}
                        </div>
                        {message.context ? (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {message.context.articlePath ? (
                              <Badge variant="outline" className="h-4 px-1.5 text-[9px]">
                                {t('context.sentArticle', { path: message.context.articlePath })}
                              </Badge>
                            ) : null}
                            {message.context.hasSelection ? (
                              <Badge variant="outline" className="h-4 px-1.5 text-[9px]">
                                {t('context.sentSelection')}
                              </Badge>
                            ) : null}
                          </div>
                        ) : null}
                      </div>

                      {jobStatus && jobStatus.kind !== 'imported' && jobStatus.kind !== 'unknown' ? (
                        <div
                          className={`ml-6 flex flex-wrap items-center gap-1.5 rounded px-2 py-1 text-[10px] ${
                            jobStatus.kind === 'failed'
                              ? 'border border-destructive/30 bg-destructive/10 text-destructive'
                              : jobStatus.kind === 'claimed' || jobStatus.kind === 'running'
                                ? 'bg-amber-500/10 text-amber-800 dark:text-amber-300'
                                : 'bg-muted/50 text-muted-foreground'
                          }`}
                        >
                          {jobStatus.kind === 'queued' ? (
                            <>
                              <Clock className="size-3 shrink-0" />
                              <span>{t('status.queued')}</span>
                            </>
                          ) : null}

                          {jobStatus.kind === 'claimed' || jobStatus.kind === 'running' ? (
                            <>
                              <UserCheck className="size-3 shrink-0" />
                              <span>
                                {jobStatus.claimedAt
                                  ? t('status.claimedSince', {
                                      account: jobStatus.claimedBy || activeAccountId,
                                      time: formatShortTime(jobStatus.claimedAt),
                                    })
                                  : jobStatus.kind === 'claimed'
                                    ? t('status.claimed', {
                                        account: jobStatus.claimedBy || activeAccountId,
                                      })
                                    : t('status.running', {
                                        account: jobStatus.claimedBy || activeAccountId,
                                      })}
                              </span>
                              {jobStatus.leaseExpired ? (
                                <span className="font-medium text-amber-700 dark:text-amber-300">
                                  ({t('status.leaseExpired')})
                                </span>
                              ) : null}
                            </>
                          ) : null}

                          {jobStatus.kind === 'ready-to-resume' ? (
                            <>
                              <RotateCcw className="size-3 shrink-0" />
                              <span>{t('status.readyToResume')}</span>
                            </>
                          ) : null}

                          {jobStatus.kind === 'done' ? (
                            <>
                              <Check className="size-3 shrink-0 text-emerald-600" />
                              <span>{t('status.done')}</span>
                            </>
                          ) : null}

                          {jobStatus.kind === 'failed' ? (
                            <>
                              <AlertTriangle className="size-3 shrink-0" />
                              <span className="break-words">
                                {t('status.failed', {
                                  message: jobStatus.message || t('status.failedFallback'),
                                })}
                              </span>
                            </>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  )
                }

                const longReply = isLongMuseReply(message.contentMarkdown)
                const isExpanded = Boolean(expandedReplyIds[message.messageId])
                const isCollapsed = longReply && !isExpanded
                const isCopied = copiedMessageId === message.messageId

                return (
                  <div
                    key={message.messageId}
                    className="mr-2 space-y-2 rounded-lg border bg-card px-3 py-2.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <Sparkles className="size-3 shrink-0 text-primary" />
                        <span className="font-semibold text-foreground">{t('bubble.muse')}</span>
                        {message.accountId ? (
                          <Badge variant="secondary" className="h-4 px-1.5 text-[9px]">
                            {message.accountId}
                          </Badge>
                        ) : null}
                      </div>
                      <span className="shrink-0">{formatShortTime(message.at)}</span>
                    </div>

                    <div
                      className={
                        isCollapsed
                          ? 'relative max-h-72 overflow-hidden text-xs'
                          : 'text-xs'
                      }
                    >
                      <StreamdownRenderer markdown={message.contentMarkdown} />
                      {isCollapsed ? (
                        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-card to-transparent" />
                      ) : null}
                    </div>

                    {longReply ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-[10px] text-muted-foreground"
                        onClick={() =>
                          setExpandedReplyIds((prev) => ({
                            ...prev,
                            [message.messageId]: !isExpanded,
                          }))
                        }
                      >
                        {isExpanded ? (
                          <>
                            <ChevronUp className="mr-1 size-3" />
                            {t('bubble.collapse')}
                          </>
                        ) : (
                          <>
                            <ChevronDown className="mr-1 size-3" />
                            {t('bubble.expand')}
                          </>
                        )}
                      </Button>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-1 border-t pt-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[10px]"
                        disabled={!activeFileTabPath || busyActionId === `save-active:${message.messageId}`}
                        onClick={() => void handleSaveToActiveArticle(message)}
                      >
                        {busyActionId === `save-active:${message.messageId}` ? (
                          <Loader2 className="mr-1 size-3 animate-spin" />
                        ) : (
                          <Save className="mr-1 size-3" />
                        )}
                        {t('bubble.saveActive')}
                      </Button>

                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[10px]"
                        disabled={busyActionId === `new-article:${message.messageId}`}
                        onClick={() => void handleCreateNewArticle(message)}
                      >
                        {busyActionId === `new-article:${message.messageId}` ? (
                          <Loader2 className="mr-1 size-3 animate-spin" />
                        ) : (
                          <FilePlus2 className="mr-1 size-3" />
                        )}
                        {t('bubble.createArticle')}
                      </Button>

                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-[10px]"
                        onClick={() => void handleCopyReply(message)}
                      >
                        {isCopied ? (
                          <Check className="mr-1 size-3 text-emerald-600" />
                        ) : (
                          <Copy className="mr-1 size-3" />
                        )}
                        {isCopied ? t('bubble.copied') : t('bubble.copy')}
                      </Button>

                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-[10px]"
                        disabled={busyActionId === `to-deep:${message.messageId}`}
                        onClick={() => void handleReplyToDeepGenerate(message)}
                      >
                        {busyActionId === `to-deep:${message.messageId}` ? (
                          <Loader2 className="mr-1 size-3 animate-spin" />
                        ) : (
                          <Layers className="mr-1 size-3" />
                        )}
                        {t('bubble.toDeep')}
                      </Button>
                    </div>
                  </div>
                )
              })}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        <footer className="shrink-0 space-y-2 border-t bg-muted/10 p-2.5">
          {mode === 'ask' &&
          (attachedArticlePath ||
            attachedSelectionText ||
            attachedWorkspaceFolder ||
            hasDismissedAvailableContext) ? (
            <div className="flex flex-wrap items-center gap-1">
              {attachedArticlePath ? (
                <Badge
                  variant="secondary"
                  className="max-w-full gap-1 py-0.5 pl-1.5 pr-1 text-[10px]"
                >
                  <FileText className="size-3 shrink-0" />
                  <span className="truncate">
                    {t('context.article', { name: getPathBaseName(attachedArticlePath) })}
                  </span>
                  <button
                    type="button"
                    className="rounded hover:bg-muted"
                    aria-label={t('context.removeChip')}
                    onClick={() => setArticleChipDismissed(true)}
                  >
                    <X className="size-3" />
                  </button>
                </Badge>
              ) : null}

              {attachedSelectionText && editorSelectionQuote ? (
                <Badge
                  variant="secondary"
                  className="max-w-full gap-1 py-0.5 pl-1.5 pr-1 text-[10px]"
                >
                  <Quote className="size-3 shrink-0" />
                  <span className="truncate">
                    {t('context.selection', { lines: selectionLineLabel })}
                  </span>
                  <button
                    type="button"
                    className="rounded hover:bg-muted"
                    aria-label={t('context.removeChip')}
                    onClick={() => setSelectionChipDismissed(true)}
                  >
                    <X className="size-3" />
                  </button>
                </Badge>
              ) : null}

              {attachedWorkspaceFolder ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge
                      variant="outline"
                      className="max-w-full gap-1 py-0.5 pl-1.5 pr-1 text-[10px]"
                    >
                      <FolderOpen className="size-3 shrink-0" />
                      <span className="truncate">
                        {t('context.workspace', { name: getPathBaseName(attachedWorkspaceFolder) })}
                      </span>
                      <button
                        type="button"
                        className="rounded hover:bg-muted"
                        aria-label={t('context.removeChip')}
                        onClick={() => setWorkspaceChipDismissed(true)}
                      >
                        <X className="size-3" />
                      </button>
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent side="top">{attachedWorkspaceFolder}</TooltipContent>
                </Tooltip>
              ) : null}

              {hasDismissedAvailableContext ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-5 px-1.5 text-[10px] text-muted-foreground"
                  onClick={() => {
                    setArticleChipDismissed(false)
                    setSelectionChipDismissed(false)
                    setWorkspaceChipDismissed(false)
                  }}
                >
                  <RotateCcw className="mr-1 size-2.5" />
                  {t('context.restoreContext')}
                </Button>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant={mode === 'ask' ? 'default' : 'outline'}
              className="h-6 px-2 text-[10px]"
              onClick={() => setMode('ask')}
            >
              <Sparkles className="mr-1 size-3" />
              {t('mode.ask')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === 'deep' ? 'default' : 'outline'}
              className="h-6 px-2 text-[10px]"
              onClick={() => setMode('deep')}
            >
              <Layers className="mr-1 size-3" />
              {t('mode.deep')}
            </Button>
          </div>

          <div className="flex items-end gap-1.5">
            <Textarea
              ref={textareaRef}
              rows={2}
              className="max-h-36 min-h-[52px] resize-none text-xs"
              placeholder={
                mode === 'deep' ? t('mode.deepPlaceholder') : t('mode.askPlaceholder')
              }
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            <Button
              type="button"
              size="sm"
              className="h-9 shrink-0 px-2.5 text-xs"
              disabled={!input.trim() || sending || submittingDeep}
              onClick={() => void handleSubmit()}
            >
              {sending || submittingDeep ? (
                <Loader2 className="mr-1 size-3.5 animate-spin" />
              ) : mode === 'deep' ? (
                <Layers className="mr-1 size-3.5" />
              ) : (
                <Send className="mr-1 size-3.5" />
              )}
              {mode === 'deep' ? t('mode.queueDeep') : t('mode.send')}
            </Button>
          </div>

          <p className="truncate text-[10px] text-muted-foreground">
            {t('honestFooter', { folder: sharedFolder })}
          </p>
        </footer>

        <MuseHandoffDialog
          open={handoffDialogOpen}
          onOpenChange={setHandoffDialogOpen}
          activeAccount={activeAccount}
          accounts={accounts}
          onSwitchAccount={switchActiveAccount}
          onRequestAddAccount={() => setAccountDialogOpen(true)}
        />

        <MuseAccountDialog
          open={accountDialogOpen}
          onOpenChange={setAccountDialogOpen}
          editingAccount={null}
          hasStoredKey={false}
          onSave={async (payload) => {
            await saveAccount(payload)
          }}
          onTestEndpoint={testAccountEndpoint}
        />

        <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('history.deleteTitle')}</AlertDialogTitle>
              <AlertDialogDescription>
                {t('history.deleteDescription', {
                  title: activeChat?.title || activeChatId || '',
                })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deletingChat}>
                {t('history.cancel')}
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={deletingChat}
                onClick={(event) => {
                  event.preventDefault()
                  void handleDeleteCurrentChat()
                }}
              >
                {deletingChat ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : null}
                {t('history.confirmDelete')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </TooltipProvider>
  )
}
