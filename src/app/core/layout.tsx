'use client'
// Modified for the web fork on 2026-11-14; see FORK.md.

import { ThemeProvider } from "@/components/theme-provider"
import { isTauri } from "@/lib/platform/detect"
import { CloseBehaviorGuard } from "@/components/close-behavior-guard"
import useSettingStore from "@/stores/setting"
import { useEffect, useRef, useState } from "react";
import { getSqlAdapter, initAllDatabases } from "@/db"
import { applyDayjsLocale } from "@/lib/dayjs-locale"
import { useI18n } from "@/hooks/useI18n"
import useVectorStore from "@/stores/vector"
import useImageStore from "@/stores/imageHosting"
import useShortcutStore from "@/stores/shortcut"
import useEditorShortcutStore from "@/stores/editor-shortcut"
import useUpdateStore from "@/stores/update"
import initQuickRecordText from "@/lib/shortcut/quick-record-text"
import { useRouter, usePathname, useSearchParams } from "next/navigation"
import initShowWindow from "@/lib/shortcut/show-window"
import { initMcp } from "@/lib/mcp/init"
import { reportAppStart } from "@/lib/event-report"
import { SessionGuard, TopAppBar, WebDialogHost, WebDialogProvider } from "@/components/web-chrome"
import { platform } from '@/lib/platform'
import { TextSizeProvider } from "@/contexts/text-size-context"
import { SyncConfirmDialog } from "@/components/sync-confirm-dialog"
import { takeRecoveryNotice } from "@/lib/web/recovery-notice"
import { applyThemeColors } from "@/lib/theme-utils"
import { applyAppFontFamily } from "@/lib/font-settings"
import emitter from "@/lib/emitter"
import { isEditableKeyboardTarget } from "@/lib/is-editable-keyboard-target"
import useArticleStore from "@/stores/article"
import { resolveOpenedMarkdownPath } from "@/lib/opened-files"
import { useToast } from "@/hooks/use-toast"
import { initAutoDataSyncRuntime } from "@/lib/sync/auto-data-sync-queue"
import { initManagedBackupRuntime } from "@/lib/backup/managed-backup"
import { useSidebarStore } from "@/stores/sidebar"
import { useTranslations } from "next-intl"
import { SettingsDialog } from "./setting/components/settings-dialog"
import { settingSections, type SettingSection, useSettingsDialogStore } from "@/stores/settings-dialog"
import { MemoryAutoNotifications } from "@/components/memories/memory-auto-notifications"
import { WebClipperBridge } from "@/components/web-clipper-bridge"
import { LocalMcpBridge } from "@/components/local-mcp-bridge"
import { PluginCommandPalette } from "@/components/plugins/plugin-command-palette"
import { PluginHostBridge } from "@/components/plugins/plugin-host-bridge"
import { PluginDialogHost } from "@/components/plugins/plugin-dialog-host"
import { isPluginKillSwitchActive } from "@/lib/plugins/plugin-kill-switch"
import { DesktopScreenshotBridge } from "@/components/desktop-screenshot-bridge"

// DA28-09: one init step that failed in isolation. The shell keeps
// rendering (AD-151 item 5); failures are shown in the degradation
// banner with a retry button each instead of console-only.
interface InitStepFailure {
  id: string
  label: string
  message: string
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const { initSettingData, uiScale, customThemeColors, recordToolbarConfig, appFontFamily } = useSettingStore()
  const { initMainHosting } = useImageStore()
  const { currentLocale } = useI18n()
  const { initShortcut, activeShortcuts, initialized: shortcutsInitialized, recordingShortcut } = useShortcutStore()
  const screenshotShortcut = activeShortcuts.find((shortcut) => shortcut.key === 'screenshotRecord')?.value ?? ''
  const { initEditorShortcuts } = useEditorShortcutStore()
  const { initVectorDb } = useVectorStore()
  const { initUpdateStore, checkForUpdates } = useUpdateStore()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const lastContentPathRef = useRef('/core/main')
  const { openSettings } = useSettingsDialogStore()
  const openPluginInstall = useSettingsDialogStore((state) => state.openPluginInstall)
  const t = useTranslations()
  const { toast } = useToast()
  const [pluginsReady, setPluginsReady] = useState(false)
  // One-time banner after a recovery-code login (G47): the login
  // page sets the flag, this layout reads it once on mount. The
  // banner sits under the top app bar and pushes the content down
  // while visible; dismissing it restores the normal layout.
  const [recoveryNotice, setRecoveryNotice] = useState(false)

  useEffect(() => {
    if (takeRecoveryNotice()) {
      setRecoveryNotice(true)
    }
  }, [])

  const [initFailures, setInitFailures] = useState<InitStepFailure[]>([])
  const initRetryFnsRef = useRef(new Map<string, () => Promise<void>>())

  // DA28-09: re-run one failed init step without reloading. The runner
  // is registered by runInitStep inside the boot effect; after unmount
  // the effect's cancelled flag makes a late retry a no-op.
  const retryInitStep = (id: string) => {
    const fn = initRetryFnsRef.current.get(id)
    if (fn) void fn()
  }

  useEffect(() => {
    let cancelled = false
    let unlistenPluginInstall: (() => void) | undefined
    const handlePluginInstall = (request: { pluginId?: unknown }) => {
      if (typeof request.pluginId !== 'string') return
      // DA13-N05: the B3 deep-link install path is closed in web. The
      // listener below is already not registered in web (A30-03), but
      // the handler itself must also refuse, so a future window adapter
      // that supports listen cannot revive this path without a gate:
      // an install request in web opens the plugins settings page,
      // which is gated (the market is off), instead of the review
      // dialog.
      if (isPluginKillSwitchActive()) {
        openSettings('plugins')
        return
      }
      openPluginInstall(request.pluginId)
    }
    const registerPluginInstallListener = async () => {
      // Web fork (Fase 1, A30-03): window.listen is a desktop-only
      // capability that always rejects in web mode, so registering
      // it here only produced an unhandled rejection on every boot.
      // The drain below returns [] in web mode anyway.
      if (!isTauri()) return
      const window = platform.window.getCurrentWindow()
      unlistenPluginInstall = await window.listen<{ pluginId: string }>('plugin-install-request', (event) => handlePluginInstall(event.payload))
      const pending = await platform.invoke.invoke<Array<{ pluginId: string }>>('drain_pending_plugin_install_requests')
      if (!cancelled) pending.forEach(handlePluginInstall)
    }
    void registerPluginInstallListener()
    return () => {
      cancelled = true
      unlistenPluginInstall?.()
    }
  }, [openPluginInstall, openSettings])

  useEffect(() => {
    let cancelled = false
    let unlistenOpenFiles: (() => void) | undefined

    const openMarkdownFiles = async (paths: string[]) => {
      if (paths.length === 0) {
        return
      }

      const articleStore = useArticleStore.getState()
      let openedCount = 0

      for (const path of paths) {
        const resolvedPath = await resolveOpenedMarkdownPath(path)
        if (!resolvedPath) {
          continue
        }

        await articleStore.setActiveFilePath(resolvedPath)
        openedCount += 1
      }

      if (openedCount > 0 && pathname !== '/core/main') {
        router.replace('/core/main')
      }

      if (openedCount === 0) {
        toast({
          title: t('record.chat.artifacts.openFailed'),
          description: t('article.file.error.selectExistingMarkdown'),
          variant: 'destructive',
        })
      }
    }

    const registerOpenFileListener = async () => {
      // Web fork (Fase 1, A30-03): same desktop-only listener as
      // above; skip it in web mode instead of rejecting every boot.
      if (!isTauri()) return
      const window = platform.window.getCurrentWindow()
      const unlisten = await window.listen<string[]>('open-files', (event) => {
        void openMarkdownFiles(event.payload)
      })

      if (cancelled) {
        unlisten()
        return
      }
      unlistenOpenFiles = unlisten

      const pendingPaths = await platform.invoke.invoke<string[]>('drain_pending_open_files')
      await openMarkdownFiles(pendingPaths)
    }

    void registerOpenFileListener()

    return () => {
      cancelled = true
      unlistenOpenFiles?.()
    }
  }, [pathname, router, toast])

  useEffect(() => {
    const recordToolLabels: Record<string, string> = {
      text: t('record.mark.type.text'),
      recording: t('record.mark.type.recording'),
      scan: t('record.mark.type.screenshot'),
      image: t('record.mark.type.image'),
      link: t('record.mark.type.link'),
      file: t('record.mark.type.file'),
      todo: t('record.mark.type.todo'),
    }

    void platform.invoke.invoke('update_tray_record_toolbar_config', {
      screenshotShortcut: shortcutsInitialized ? screenshotShortcut : undefined,
      shortcutRecording: Boolean(recordingShortcut),
      config: recordToolbarConfig.map((item) => ({
        ...item,
        label: recordToolLabels[item.id] || item.id,
      })),
      labels: {
        quickRecord: t('tray.quickRecord'),
        moreRecord: t('tray.moreRecord'),
        open: t('tray.open'),
        showMain: t('tray.showMain'),
        newNote: t('tray.newNote'),
        newFolder: t('tray.newFolder'),
        settings: t('tray.settings'),
        window: t('tray.window'),
        pinToggle: t('tray.pinToggle'),
        hideWindow: t('tray.hideWindow'),
        quit: t('tray.quit'),
      },
    }).catch((error) => {
      console.debug('Failed to sync tray record toolbar config:', error)
    })
  }, [recordToolbarConfig, screenshotShortcut, shortcutsInitialized, recordingShortcut, t])

  useEffect(() => {
    let cancelled = false
    let unlistenTrayAction: (() => void) | undefined
    let unlistenOpenSettings: (() => void) | undefined

    const navigateToMain = async () => {
      const store = await platform.store.load('store.json')
      await store.set('currentPage', '/core/main')
      await store.save()

      if (pathname !== '/core/main') {
        router.replace('/core/main')
      }
    }

    const showSidebarTab = async (tab: 'files' | 'notes') => {
      await navigateToMain()

      const sidebar = useSidebarStore.getState()
      if (!sidebar.leftSidebarVisible) {
        await sidebar.toggleLeftSidebar()
      }
      await useSidebarStore.getState().setLeftSidebarTab(tab)
    }

    const togglePin = async () => {
      const store = await platform.store.load('store.json')
      const currentPin = await store.get<boolean>('pin')
      const nextPin = !currentPin

      await platform.window.getCurrentWindow().setAlwaysOnTop(nextPin)
      await store.set('pin', nextPin)
      await store.save()
      emitter.emit('window-pin-changed', nextPin)
    }

    const ensureFileTreeLoaded = async () => {
      const articleStore = useArticleStore.getState()
      if (articleStore.fileTree.length === 0) {
        await articleStore.loadFileTree()
      }
    }

    const handleTrayAction = async (action: string) => {
      switch (action) {
        case 'new-note':
          await showSidebarTab('files')
          await ensureFileTreeLoaded()
          await useArticleStore.getState().newFile()
          break
        case 'new-folder':
          await showSidebarTab('files')
          await ensureFileTreeLoaded()
          await useArticleStore.getState().newFolder()
          break
        case 'record-audio':
          await showSidebarTab('notes')
          emitter.emit('toolbar-shortcut-recording')
          break
        case 'record-screenshot':
        case 'screenshot':
          emitter.emit('desktop-screenshot-trigger')
          break
        case 'record-text':
        case 'text':
          await showSidebarTab('notes')
          emitter.emit('toolbar-shortcut-text')
          break
        case 'record-link':
        case 'link':
          await showSidebarTab('notes')
          emitter.emit('toolbar-shortcut-link')
          break
        case 'record-image':
          await showSidebarTab('notes')
          emitter.emit('toolbar-shortcut-image')
          break
        case 'record-file':
          await showSidebarTab('notes')
          emitter.emit('toolbar-shortcut-file')
          break
        case 'record-todo':
          await showSidebarTab('notes')
          emitter.emit('toolbar-shortcut-todo')
          break
        case 'pin-window':
        case 'pin':
          await togglePin()
          break
        default:
          break
      }
    }

    const registerTrayListeners = async () => {
      const window = platform.window.getCurrentWindow()
      const trayActionUnlisten = await window.listen<string>('tray-action', (event) => {
        void handleTrayAction(event.payload)
      })
      const openSettingsUnlisten = await window.listen<string>('open-settings', () => {
        openSettings()
      })

      if (cancelled) {
        trayActionUnlisten()
        openSettingsUnlisten()
        return
      }

      unlistenTrayAction = trayActionUnlisten
      unlistenOpenSettings = openSettingsUnlisten
    }

    void registerTrayListeners()

    return () => {
      cancelled = true
      unlistenTrayAction?.()
      unlistenOpenSettings?.()
    }
  }, [openSettings, pathname, router])

  useEffect(() => {
    if (pathname.startsWith('/core/setting')) {
      const pathSection = pathname.split('/')[3]
      const querySection = searchParams.get('anchor')
      const requestedSection = pathSection || querySection
      const normalizedSection = requestedSection === 'dev' ? 'general' : requestedSection
      const section = settingSections.includes(normalizedSection as SettingSection)
        ? normalizedSection as SettingSection
        : undefined

      openSettings(section)
      router.replace(lastContentPathRef.current)
      return
    }

    lastContentPathRef.current = pathname
  }, [openSettings, pathname, router, searchParams])

  // 重定向旧路径到新的 /core/main
  useEffect(() => {
    async function redirectOldPaths() {
      if (pathname === '/core/article' || pathname === '/core/record') {
        const store = await platform.store.load('store.json')
        await store.set('currentPage', '/core/main')
        await store.save()
        router.replace('/core/main')
      }
    }
    redirectOldPaths()
  }, [pathname, router])

  useEffect(() => {
    let cancelled = false
    let stopManagedBackup: (() => void) | undefined
    let stopQuickRecord: (() => void) | undefined
    let stopWiki: (() => void) | undefined

    void reportAppStart()

    // Web fork (Fase 1, V2-08): runtime mode for the explicit step
    // decisions below (steps 7, 11, 18). Desktop runs every step as
    // upstream; web skips or no-ops only the steps named there.
    const webMode = !isTauri()

    // DA28-09: run one init step in isolation. A failure is recorded
    // for the degradation banner and never cancels the steps after it.
    // The step result is returned so steps that produce a cleanup
    // function keep working; undefined means the step failed. The
    // runner is registered for the banner retry button.
    const recordInitFailure = (id: string, label: string, error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      setInitFailures((prev) => {
        const next = prev.filter((failure) => failure.id !== id)
        next.push({ id, label, message })
        return next
      })
    }
    const clearInitFailure = (id: string) => {
      setInitFailures((prev) => prev.filter((failure) => failure.id !== id))
    }
    const runInitStep = async <T,>(id: string, label: string, fn: () => Promise<T> | T): Promise<T | undefined> => {
      if (cancelled) return undefined
      initRetryFnsRef.current.set(id, () => runInitStep(id, label, fn).then(() => undefined))
      try {
        const result = await fn()
        clearInitFailure(id)
        return result
      } catch (error) {
        console.error(`Failed to initialize app step ${id}:`, error)
        recordInitFailure(id, label, error)
        return undefined
      }
    }

    const initializeApp = async () => {
      try {
        await runInitStep('settings', 'Settings', () => initSettingData())
        await runInitStep('main-hosting', 'Main hosting', () => initMainHosting())

        // 先完成数据库和默认工作区初始化，避免首次启动时其他逻辑抢先读取空目录或未建表数据库。
        await runInitStep('databases', 'Databases', () => initAllDatabases())
        if (cancelled) return
        // Web fork (Fase 1, W4-HOOK, AD-112): H1 test-only boot proof
        // hook. Runs ONLY when the boot URL carries the test flag
        // `?e2e-boot-proof=1`. The flag is a test path only: it is
        // never set by the UI, and without it this block does
        // nothing and boot behavior is unchanged. With the flag,
        // one read-only `marks.list` query (limit 1) is issued
        // through the SQL adapter so a follow-up Playwright spec
        // can observe a browser-issued POST /api/db/batch carrying
        // the X-CSRF-Token header, and the outcome is written to
        // `window.__notegenBootProof` for the spec to read via
        // page.evaluate. Shape: `{ ok: true, rows: <row count> }`
        // on success, `{ ok: false }` on any failure. The whole
        // block is wrapped in try/catch and never throws, so the
        // hook can never break boot. The optional ready() return
        // value extension (boote2e gap G2) is NOT implemented
        // here; see AD-112 (3).
        if (searchParams.get('e2e-boot-proof') === '1') {
          try {
            const hookTarget = window as unknown as {
              __notegenBootProof?: { ok: boolean; rows?: number }
            }
            const rows = await getSqlAdapter().query({ kind: 'marks.list', limit: 1 })
            hookTarget.__notegenBootProof = { ok: true, rows: rows.length }
          } catch {
            const hookTarget = window as unknown as {
              __notegenBootProof?: { ok: boolean; rows?: number }
            }
            hookTarget.__notegenBootProof = { ok: false }
          }
        }
        await runInitStep('workspace-path-moves', 'Workspace path moves', async () => {
          const { resumeWorkspacePathMoves } = await import('@/lib/sync/workspace-path-moves')
          resumeWorkspacePathMoves()
        })
        setPluginsReady(true)
        // Web fork (Fase 1, V2-08): step 7 is skipped explicitly in web
        // mode. Self-hosted sync is not part of the web MVP (AD-11), and
        // this step reads the self_hosted_sync_profiles table that AD-05
        // removed from the Postgres schema, so running it would fail even
        // against a healthy database and fail the step alone (DA28-09:
        // recorded in the degradation banner) without cancelling the
        // steps after it. Desktop behavior is unchanged.
        if (!webMode) {
          await runInitStep('self-hosted-sync', 'Self-hosted sync', async () => {
            const { refreshSelfHostedSyncRuntime } = await import('@/lib/self-hosted-sync/lifecycle')
            await refreshSelfHostedSyncRuntime()
          })
        }
        const { runMemoryMaintenance } = await import('@/lib/memory/auto-memory')
        void runMemoryMaintenance()
        const {
          reconcileMemoryEmbeddingModel,
          reindexPendingMemories,
        } = await import('@/db/memories')
        await runInitStep('memory-embedding-model', 'Memory embedding model', () => reconcileMemoryEmbeddingModel())
        void reindexPendingMemories()
        // Web fork (Fase 1, V2-08): step 11 is skipped explicitly in web
        // mode. Auto data sync reads provider tokens from the store, and
        // AD-16 forbids whole secrets from reaching the browser; remote
        // sync protocols are also outside the web MVP (AD-11). Desktop
        // behavior is unchanged.
        if (!webMode) {
          await runInitStep('auto-data-sync', 'Auto data sync', () => initAutoDataSyncRuntime())
        }
        if (cancelled) return
        // Web fork (Fase 1, V3-24): the wiki runtime is skipped
        // explicitly in web mode. Wiki generation is not available
        // in the MVP (audit section 4.3, AD-20): its runtime needs
        // the file shim, the database shim, and the AI transport,
        // none of which exist for wiki in Fase 1. The no-op keeps
        // the same cleanup shape, so the cancelled/stop wiring
        // below is unchanged. WikiMetadata blocks in existing
        // notes are left untouched; the runtime must never delete
        // or rewrite them. Desktop behavior is unchanged.
        let cleanupWiki: () => void = () => {}
        if (!webMode) {
          cleanupWiki = (await runInitStep('wiki', 'Wiki', async () => {
            const { initWikiRuntime } = await import('@/lib/wiki/runtime')
            return initWikiRuntime()
          })) ?? (() => {})
        }
        if (cancelled) { cleanupWiki(); return }
        stopWiki = cleanupWiki
        // Web fork (Fase 1, F-05-03): the managed backup runtime is
        // desktop only, so it is skipped explicitly in web mode like
        // the wiki runtime above. stopManagedBackup stays undefined
        // in web mode and the cleanup below already guards with ?.
        if (!webMode) {
          await runInitStep('managed-backup', 'Managed backup', () => {
            stopManagedBackup = initManagedBackupRuntime()
          })
        }

        void initShortcut().catch((error) => {
          console.error('Failed to initialize global shortcuts:', error)
          recordInitFailure('shortcuts', 'Global shortcuts', error)
        })
        await runInitStep('editor-shortcuts', 'Editor shortcuts', () => initEditorShortcuts())
        await runInitStep('vector-db', 'Vector database', () => initVectorDb())
        if (cancelled) return
        await runInitStep('vector-indexed-files', 'Vector indexed files', () => useArticleStore.getState().initVectorIndexedFiles())
        if (cancelled) return

        // Web fork (Fase 1, V2-08): step 18 is an explicit no-op in web
        // mode. There is no separate quick-record window in a browser
        // (AD-20); the replacement is the record form in the main
        // window. The no-op returns the same cleanup shape, so the
        // cancelled/stop wiring below is unchanged. Without this,
        // getCurrentWindow().listen() rejects and fails the quick-record
        // step alone (DA28-09). Desktop behavior is unchanged.
        const cleanupQuickRecord: () => void = webMode ? () => {} : (await runInitStep('quick-record', 'Quick record', () => initQuickRecordText())) ?? (() => {})
        if (cancelled) {
          cleanupQuickRecord()
          return
        }
        stopQuickRecord = cleanupQuickRecord
        await runInitStep('show-window', 'Show window', () => initShowWindow())
        await runInitStep('mcp', 'MCP', () => initMcp())

        // Web fork (Fase 1, V3-21, AD-42): the updater trigger is
        // guarded in web mode. Updates are deployed on the server;
        // the desktop update check must never run in a browser.
        // Desktop behavior is unchanged.
        if (!webMode) {
          await runInitStep('update-store', 'Update store', () => initUpdateStore())
          if (cancelled) return
          checkForUpdates()
        }
      } catch (error) {
        // DA28-09: safety net only. Every step above records its own
        // failure; this catch covers throws from code between steps
        // (dynamic imports, setters) and records them instead of
        // logging to the console only.
        console.error('Failed to initialize app core:', error)
        recordInitFailure('boot', 'App startup', error)
      }
    }

    void initializeApp()

    return () => {
      cancelled = true
      stopManagedBackup?.()
      stopQuickRecord?.()
      stopWiki?.()
    }
  }, [])

  // 应用界面缩放
  useEffect(() => {
    if (uiScale && uiScale !== 100) {
      document.documentElement.style.fontSize = `${uiScale}%`
    }
  }, [uiScale])

  // 应用字体
  useEffect(() => {
    applyAppFontFamily(appFontFamily)
  }, [appFontFamily])

  // 应用自定义主题颜色
  useEffect(() => {
    applyThemeColors(customThemeColors)
  }, [customThemeColors])

  useEffect(() => {
    applyDayjsLocale(currentLocale)
  }, [currentLocale])

  // 禁用浏览器后退快捷键（Backspace）和添加搜索快捷键（Cmd/Ctrl+F）
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 搜索快捷键：Cmd+F (macOS) 或 Ctrl+F (Windows/Linux)
      if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
        if (e.defaultPrevented) return

        // 检查焦点是否在编辑器内
        const target = e.target instanceof Element ? e.target : null
        const isFocusInEditor = Boolean(target?.closest('#aritcle-md-editor'))

        // 如果焦点在编辑器内，触发编辑器搜索
        if (isFocusInEditor) {
          e.preventDefault()
          // 触发编辑器内搜索
          emitter.emit('editor-search-trigger' as any)
          return
        }

        // 否则聚焦左侧栏搜索
        e.preventDefault()
        if (pathname !== '/core/main') router.push('/core/main')
        void useSidebarStore.getState().requestSidebarSearchFocus()
        return
      }

      // 如果按下 Backspace 键，且不在可编辑元素中
      if (e.key === 'Backspace') {
        const editableTarget = isEditableKeyboardTarget(e.target)
        if (editableTarget) {
          return
        }

        // 否则阻止默认的后退行为
        e.preventDefault()
      }

    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [pathname, router])

  // Web fork (Fase 1, V3-03 slot 03b): the session guard is the
  // second seam after the boot guard in src/app/page.tsx. It probes
  // the session before the shell renders, blocks deep links without
  // a proven session, and redirects to the login page on expiry.
  // In the desktop shell it renders children unchanged.
  return (
    <SessionGuard>
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
    >
      <TextSizeProvider>
        <WebDialogProvider>
          <TopAppBar />
          {recoveryNotice ? (
            <div
              role="alert"
              className="fixed top-9 right-0 left-0 z-40 flex h-10 w-full shrink-0 items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 text-sm"
            >
              <span className="min-w-0 flex-1 truncate">
                {t('settings.security.totp.recoveryLoginNotice')}
              </span>
              <button
                type="button"
                className="shrink-0 font-medium underline underline-offset-2"
                onClick={() => {
                  setRecoveryNotice(false)
                  openSettings('security')
                }}
              >
                {t('settings.security.totp.recoveryLoginSettings')}
              </button>
              <button
                type="button"
                aria-label={t('settings.security.totp.dismiss')}
                className="shrink-0 font-medium underline underline-offset-2"
                onClick={() => setRecoveryNotice(false)}
              >
                {t('settings.security.totp.dismiss')}
              </button>
            </div>
          ) : null}
          {initFailures.length > 0 ? (
            <div role="alert" className="mx-3 mt-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm">
              <p className="font-medium">{t('init.degradedTitle')}</p>
              <p className="mt-1 opacity-80">{t('init.degradedBody')}</p>
              <ul className="mt-2 space-y-1">
                {initFailures.map((failure) => (
                  <li key={failure.id} className="flex items-center gap-2">
                    <span className="flex-1">
                      {failure.label}: {failure.message}
                    </span>
                    <button
                      type="button"
                      className="shrink-0 rounded border px-2 py-0.5"
                      onClick={() => retryInitStep(failure.id)}
                    >
                      {t('init.retry')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <main className={`flex flex-1 flex-col overflow-hidden w-full ${recoveryNotice ? 'h-[calc(100vh-76px)] mt-[76px]' : 'h-[calc(100vh-36px)] mt-9'}`}>
            {children}
          </main>
          <SettingsDialog />
          <SyncConfirmDialog />
          <MemoryAutoNotifications />
          {/* Web fork (Fase 1, A30-03): both bridges invoke
              desktop-only commands that are disabled in web mode;
              mounting them only produced a rejection and a console
              error on every boot. Desktop behavior is unchanged. */}
          {isTauri() ? <WebClipperBridge /> : null}
          {isTauri() ? <DesktopScreenshotBridge ready={pluginsReady} /> : null}
          <LocalMcpBridge />
          <PluginHostBridge ready={pluginsReady} locale={currentLocale} />
          <PluginCommandPalette />
          <PluginDialogHost />
          <CloseBehaviorGuard />
          <WebDialogHost />
        </WebDialogProvider>
      </TextSizeProvider>
    </ThemeProvider>
    </SessionGuard>
  );
}
