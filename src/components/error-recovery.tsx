'use client'

import { useEffect, useState } from 'react'
import {
  ArrowLeftIcon,
  ArchiveIcon,
  BrushCleaningIcon,
  BugIcon,
  CircleAlertIcon,
  ClipboardIcon,
  DatabaseIcon,
  FolderOpenIcon,
  InfoIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  Trash2Icon,
} from 'lucide-react'
import { isTauri, platform, platform as platformAdapters } from '@/lib/platform'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { useTranslations } from 'next-intl'
import { isMobileDevice } from '@/lib/check'

type RecoveryAction =
  | 'exit'
  | 'clear-cache'
  | 'open-data'
  | 'delete-canvas'
  | 'clear-canvases'
  | 'reset-settings'
  | 'export-backup'
  | 'reset-database'
  | 'report-issue'

interface StoredTab {
  id: string
  path: string
  canvasId?: string
}

interface CanvasRecoveryContext {
  id: string
  title?: string
}

interface DiagnosticContext {
  appVersion?: string
  platform?: string
  osVersion?: string
  page?: string
}

const CANVAS_TAB_PREFIX = 'canvas://project/'
const EDITOR_WORKSPACE_LAYOUT_STORE_KEY = 'editorWorkspaceLayout:main'
const TEMPORARY_DIRECTORIES = ['canvas-thumbnails', 'temp_screenshot'] as const
const LAYOUT_STORAGE_KEYS = [
  'leftSidebarVisible',
  'centerPanelVisible',
  'rightSidebarVisible',
  'leftSidebarTab',
  'canvas-manager-view-mode',
  'canvas-manager-sort-mode',
] as const
const LAYOUT_STORAGE_PREFIX = 'react-resizable-panels:main-layout:'
const DATABASE_RESET_PHRASE = 'DELETE DATABASE'
const SETTINGS_RESET_PHRASE = 'RESET SETTINGS'
const GITHUB_BUG_REPORT_URL = 'https://github.com/codexu/note-gen/issues/new'

function getCanvasIdFromTab(tab?: StoredTab) {
  if (!tab) return null
  if (tab.canvasId) return tab.canvasId
  return tab.path.startsWith(CANVAS_TAB_PREFIX)
    ? tab.path.slice(CANVAS_TAB_PREFIX.length) || null
    : null
}

function getSafeRoute() {
  return isMobileDevice() ? '/mobile/chat' : '/core/main'
}

async function clearStartupState() {
  const store = await platform.store.load('store.json')
  await store.set('openTabs', [])
  await store.set('activeTabId', '')
  await store.set('activeFilePath', '')
  await store.set('currentPage', getSafeRoute())
  await store.delete(EDITOR_WORKSPACE_LAYOUT_STORE_KEY)
  await store.save()
}

function openSafeRoute() {
  window.location.replace('/')
}

export function ErrorRecovery({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  const [activeAction, setActiveAction] = useState<RecoveryAction | null>(null)
  const [actionError, setActionError] = useState('')
  const [actionMessage, setActionMessage] = useState('')
  const [copied, setCopied] = useState(false)
  const [canvasContext, setCanvasContext] = useState<CanvasRecoveryContext | null>(null)
  const [diagnosticContext, setDiagnosticContext] = useState<DiagnosticContext>({})
  const [databaseResetOpen, setDatabaseResetOpen] = useState(false)
  const [databaseResetAcknowledged, setDatabaseResetAcknowledged] = useState(false)
  const [databaseResetPhrase, setDatabaseResetPhrase] = useState('')
  const [settingsResetOpen, setSettingsResetOpen] = useState(false)
  const [settingsResetAcknowledged, setSettingsResetAcknowledged] = useState(false)
  const [settingsResetPhrase, setSettingsResetPhrase] = useState('')
  const t = useTranslations('app.errorRecovery')
  const tc = useTranslations('common')

  // Web variant (DA28-14): in the browser there is no local
  // database file, no file manager, and no desktop save dialog.
  // Desktop-only actions are hidden, destructive server-side
  // actions need typed confirmation, and copy must say what the
  // action really deletes on the server.
  const isWeb = !isTauri()

  useEffect(() => {
    console.error('应用错误:', error)
  }, [error])

  useEffect(() => {
    let cancelled = false

    async function resolveRecoveryContext() {
      const nextDiagnosticContext: DiagnosticContext = {
        page: `${window.location.pathname}${window.location.search}`,
      }
      try {
        nextDiagnosticContext.appVersion = await platform.os.getAppVersion()
        nextDiagnosticContext.platform = platform.os.platform()
        nextDiagnosticContext.osVersion = platform.os.version()
      } catch (diagnosticError) {
        console.error('读取诊断环境失败:', diagnosticError)
      }
      if (!cancelled) setDiagnosticContext(nextDiagnosticContext)

      try {
        const routeCanvasId = window.location.pathname.includes('/canvas/editor')
          ? new URLSearchParams(window.location.search).get('id')
          : null
        const store = await platform.store.load('store.json')
        const tabs = await store.get<StoredTab[]>('openTabs') || []
        const activeTabId = await store.get<string>('activeTabId')
        const activeTab = tabs.find(tab => tab.id === activeTabId)
        const canvasId = routeCanvasId || getCanvasIdFromTab(activeTab)
        if (!canvasId || cancelled) return

        let title: string | undefined
        try {
          const { getCanvasProject } = await import('@/db/canvases')
          title = (await getCanvasProject(canvasId))?.title
        } catch (contextError) {
          console.error('读取异常画布信息失败:', contextError)
        }
        if (!cancelled) setCanvasContext({ id: canvasId, title })
      } catch (contextError) {
        console.error('识别异常画布失败:', contextError)
      }
    }

    void resolveRecoveryContext()
    return () => {
      cancelled = true
    }
  }, [])

  async function runRecovery(action: RecoveryAction, task: () => Promise<void>) {
    setActiveAction(action)
    setActionError('')
    setActionMessage('')
    try {
      await task()
    } catch (recoveryError) {
      console.error('恢复操作失败:', recoveryError)
      setActionError(recoveryError instanceof globalThis.Error ? recoveryError.message : t('recoveryFailed'))
      setActiveAction(null)
    }
  }

  function exitErrorPage() {
    void runRecovery('exit', async () => {
      await clearStartupState()
      openSafeRoute()
    })
  }

  function clearTemporaryData() {
    void runRecovery('clear-cache', async () => {
      // In web mode the data directory paths are virtual prefixes
      // with no files behind them, so only the browser-saved
      // layout state below is cleared. Desktop keeps the file
      // cleanup.
      if (!isWeb) {
        const dataDirectory = await platform.path.appDataDir()
        for (const directory of TEMPORARY_DIRECTORIES) {
          const path = await platform.path.join(dataDirectory, directory)
          if (await platform.fs.exists(path)) {
            await platform.fs.remove(path, { recursive: true })
          }
        }
      }
      for (const key of LAYOUT_STORAGE_KEYS) {
        window.localStorage.removeItem(key)
      }
      for (let index = window.localStorage.length - 1; index >= 0; index -= 1) {
        const key = window.localStorage.key(index)
        if (key?.startsWith(LAYOUT_STORAGE_PREFIX)) {
          window.localStorage.removeItem(key)
        }
      }
      setActionMessage(isWeb ? t('cacheClearedWeb') : t('cacheClearedDesktop'))
      setActiveAction(null)
    })
  }

  function openDataDirectory() {
    // Structural guard: the button is hidden in web mode, and the
    // web opener always rejects this call. Never reach it.
    if (isWeb) {
      setActionError(t('dataDirWebOnly'))
      return
    }
    void runRecovery('open-data', async () => {
      const configDirectory = await platform.path.appConfigDir()
      const databasePath = await platform.path.join(configDirectory, 'note.db')
      if (await platform.fs.exists(databasePath)) {
        await platform.opener.revealItemInDir(databasePath)
      } else {
        await platform.opener.openPath(configDirectory)
      }
      setActionMessage(t('dataDirOpened'))
      setActiveAction(null)
    })
  }

  function deleteCurrentCanvas() {
    if (!canvasContext) return
    void runRecovery('delete-canvas', async () => {
      const { getCanvasProject, softDeleteCanvasProject } = await import('@/db/canvases')
      const project = await getCanvasProject(canvasContext.id)
      await softDeleteCanvasProject(canvasContext.id)
      if (project?.thumbnailPath) {
        const { removeCanvasThumbnail } = await import('@/lib/canvas/thumbnail')
        await removeCanvasThumbnail(project.thumbnailPath)
      }
      await clearStartupState()
      openSafeRoute()
    })
  }

  function clearAllCanvases() {
    void runRecovery('clear-canvases', async () => {
      const { clearCanvasProjects } = await import('@/db/canvases')
      await clearCanvasProjects()
      const thumbnailDirectory = await platform.path.join(await platform.path.appDataDir(), 'canvas-thumbnails')
      if (await platform.fs.exists(thumbnailDirectory)) {
        await platform.fs.remove(thumbnailDirectory, { recursive: true })
      }
      await clearStartupState()
      openSafeRoute()
    })
  }

  function resetSettings() {
    // In web mode store.clear() queues deletion of every server
    // settings key, including the aiModelList cascade that
    // removes saved AI provider secrets, so one click from a
    // crash screen must never delete them. Require the same
    // typed-phrase protection the database reset has.
    if (isWeb && (!settingsResetAcknowledged || settingsResetPhrase !== SETTINGS_RESET_PHRASE)) return
    void runRecovery('reset-settings', async () => {
      const store = await platform.store.load('store.json')
      await store.clear()
      await store.set('currentPage', getSafeRoute())
      await store.save()
      openSafeRoute()
    })
  }

  function resetLocalDatabase() {
    // Structural guard: Level 4 is hidden in web mode, and the
    // delete_local_database command is rejected as desktop-only
    // by the web invoke router. Never reach the confirmation.
    if (isWeb) {
      setActionError(t('deleteDbWebOnly'))
      return
    }
    if (!databaseResetAcknowledged || databaseResetPhrase !== DATABASE_RESET_PHRASE) return
    void runRecovery('reset-database', async () => {
      try {
        await clearStartupState()
      } catch (startupStateError) {
        console.warn('清理启动状态失败，将继续重置数据库:', startupStateError)
      }

      try {
        const { db } = await import('@/db')
        await db.close()
      } catch (databaseCloseError) {
        console.warn('数据库连接未打开或关闭失败，将继续尝试删除:', databaseCloseError)
      }

      await platform.invoke.invoke('delete_local_database')
      await platformAdapters.process.relaunch()
    })
  }

  function exportFullBackup() {
    // Structural guard: Level 4 is hidden in web mode, and the
    // path-shaped save dialog always rejects in the browser.
    // Never reach it.
    if (isWeb) {
      setActionError(t('exportWebOnly'))
      return
    }
    void runRecovery('export-backup', async () => {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
      const outputPath = await platform.dialog.save({
        title: t('exportDialogTitle'),
        defaultPath: `note-gen-full-backup-${timestamp}.zip`,
        filters: [{
          name: 'ZIP Files',
          extensions: ['zip'],
        }],
      })

      if (!outputPath) {
        setActiveAction(null)
        return
      }

      const savedPath = await platform.invoke.invoke<string>('export_app_data', { outputPath })
      setActionMessage(t('backupExported', { path: savedPath }))
      setActiveAction(null)
    })
  }

  function handleDatabaseResetOpenChange(open: boolean) {
    setDatabaseResetOpen(open)
    if (!open) {
      setDatabaseResetAcknowledged(false)
      setDatabaseResetPhrase('')
    }
  }

  function handleSettingsResetOpenChange(open: boolean) {
    setSettingsResetOpen(open)
    if (!open) {
      setSettingsResetAcknowledged(false)
      setSettingsResetPhrase('')
    }
  }

  function getErrorDetails() {
    return [
      t('detailsError', { message: error.message || t('unknownError') }),
      error.digest ? t('detailsErrorId', { id: error.digest }) : '',
      diagnosticContext.appVersion ? t('detailsAppVersion', { version: diagnosticContext.appVersion }) : '',
      diagnosticContext.platform ? t('detailsSystem', { system: `${diagnosticContext.platform} ${diagnosticContext.osVersion || ''}`.trim() }) : '',
      t('detailsPage', { page: diagnosticContext.page || window.location.href }),
      t('detailsTime', { time: new Date().toISOString() }),
      error.stack ? `\n${error.stack}` : '',
    ].filter(Boolean).join('\n')
  }

  async function copyErrorDetails() {
    try {
      await navigator.clipboard.writeText(getErrorDetails())
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch (clipboardError) {
      console.error('复制错误信息失败:', clipboardError)
      setActionError(t('copyFailed'))
    }
  }

  const busy = activeAction !== null
  const mobile = isMobileDevice()

  function reportGitHubIssue() {
    void runRecovery('report-issue', async () => {
      let diagnosticsCopied = false
      try {
        await navigator.clipboard.writeText(getErrorDetails())
        diagnosticsCopied = true
      } catch (clipboardError) {
        console.error('复制 GitHub 反馈信息失败:', clipboardError)
      }

      const issueUrl = new URL(GITHUB_BUG_REPORT_URL)
      issueUrl.searchParams.set('template', 'bug_report.yml')
      issueUrl.searchParams.set('title', '[bug] App entered error recovery mode')
      await platform.opener.openUrl(issueUrl)
      setActionMessage(
        diagnosticsCopied ? t('issueOpenedCopied') : t('issueOpened')
      )
      setActiveAction(null)
    })
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/30 p-4">
      <Card className="w-full max-w-2xl">
        <CardHeader>
          <div className="flex items-start gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
              <CircleAlertIcon />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <Badge variant="secondary" className="self-start">{t('badge')}</Badge>
              <CardTitle>{t('title')}</CardTitle>
            </div>
          </div>
        </CardHeader>

        <CardContent className="flex flex-col gap-4">
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertTitle>{t('errorDetails')}</AlertTitle>
            <AlertDescription className="max-h-24 overflow-auto break-words font-mono text-xs">
              {error.message || t('unknownError')}
            </AlertDescription>
          </Alert>

          {actionError ? (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertTitle>{t('recoveryFailedTitle')}</AlertTitle>
              <AlertDescription>{actionError}</AlertDescription>
            </Alert>
          ) : null}

          {actionMessage ? (
            <Alert>
              <InfoIcon />
              <AlertTitle>{t('actionCompleted')}</AlertTitle>
              <AlertDescription>{actionMessage}</AlertDescription>
            </Alert>
          ) : null}

          <Card size="sm">
            <CardHeader>
              <CardTitle>{t('tryInOrder')}</CardTitle>
            </CardHeader>
            <CardContent>
              <Accordion
                type="single"
                collapsible
                defaultValue="level-1"
                className="rounded-lg border px-3"
              >
                <AccordionItem value="level-1">
                  <AccordionTrigger>
                    <span className="flex items-center gap-2">
                      <Badge variant="secondary">{t('level', { n: 1 })}</Badge>
                      {t('level1Title')}
                      <Badge variant="outline">{t('level1Risk')}</Badge>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent className="flex flex-col gap-3">
                    <Alert>
                      <InfoIcon />
                      <AlertTitle>{t('clearsTitle')}</AlertTitle>
                      <AlertDescription>
                        {t('level1Clears')}
                      </AlertDescription>
                    </Alert>
                    <Alert>
                      <InfoIcon />
                      <AlertTitle>{t('notClearsTitle')}</AlertTitle>
                      <AlertDescription>
                        {t('level1Keeps')}
                      </AlertDescription>
                    </Alert>
                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" onClick={reset} disabled={busy}>
                        <RefreshCwIcon data-icon="inline-start" />
                        {t('reloadPage')}
                      </Button>
                      <Button onClick={exitErrorPage} disabled={busy}>
                        {activeAction === 'exit'
                          ? <Spinner data-icon="inline-start" />
                          : <ArrowLeftIcon data-icon="inline-start" />}
                        {t('exitPage')}
                      </Button>
                    </div>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem value="level-2">
                  <AccordionTrigger>
                    <span className="flex items-center gap-2">
                      <Badge variant="secondary">{t('level', { n: 2 })}</Badge>
                      {t('level2Title')}
                      <Badge variant="outline">{t('level2Risk')}</Badge>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent className="flex flex-col gap-3">
                    <Alert>
                      <BrushCleaningIcon />
                      <AlertTitle>{t('clearsTitle')}</AlertTitle>
                      <AlertDescription>
                        {isWeb
                          ? t('level2ClearsWeb')
                          : t('level2ClearsDesktop')}
                      </AlertDescription>
                    </Alert>
                    <Alert>
                      <InfoIcon />
                      <AlertTitle>{t('notClearsTitle')}</AlertTitle>
                      <AlertDescription>
                        {t('level2Keeps')}
                      </AlertDescription>
                    </Alert>
                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" onClick={clearTemporaryData} disabled={busy}>
                        {activeAction === 'clear-cache'
                          ? <Spinner data-icon="inline-start" />
                          : <BrushCleaningIcon data-icon="inline-start" />}
                        {t('level2Title')}
                      </Button>
                      {!mobile && !isWeb ? (
                        <Button variant="ghost" onClick={openDataDirectory} disabled={busy}>
                          {activeAction === 'open-data'
                            ? <Spinner data-icon="inline-start" />
                            : <FolderOpenIcon data-icon="inline-start" />}
                          {t('openDataDir')}
                        </Button>
                      ) : null}
                    </div>
                  </AccordionContent>
                </AccordionItem>

                <AccordionItem value="level-3">
                  <AccordionTrigger>
                    <span className="flex items-center gap-2">
                      <Badge variant="secondary">{t('level', { n: 3 })}</Badge>
                      {t('level3Title')}
                      <Badge variant="outline">{t('level3Risk')}</Badge>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent className="flex flex-col gap-3">
                    {canvasContext ? (
                      <Alert>
                        <Trash2Icon />
                        <AlertTitle>{t('currentCanvasTitle')}</AlertTitle>
                        <AlertDescription>
                          {t('currentCanvasDesc')}
                        </AlertDescription>
                      </Alert>
                    ) : null}
                    <Alert>
                      <DatabaseIcon />
                      <AlertTitle>{isWeb ? t('allCanvases') : t('allLocalCanvases')}</AlertTitle>
                      <AlertDescription>
                        {isWeb
                          ? t('allCanvasesDescWeb')
                          : t('allCanvasesDescDesktop')}
                      </AlertDescription>
                    </Alert>
                    <Alert>
                      <RotateCcwIcon />
                      <AlertTitle>{t('appSettingsTitle')}</AlertTitle>
                      <AlertDescription>
                        {isWeb
                          ? t('appSettingsDescWeb')
                          : t('appSettingsDescDesktop')}
                      </AlertDescription>
                    </Alert>
                    <div className="flex flex-wrap gap-2">
                      {canvasContext ? (
                        <AlertDialog>
                          <AlertDialogTrigger asChild>
                            <Button variant="outline" disabled={busy}>
                              {activeAction === 'delete-canvas'
                                ? <Spinner data-icon="inline-start" />
                                : <Trash2Icon data-icon="inline-start" />}
                              {t('deleteCanvas')}
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>{t('deleteCanvasConfirmTitle')}</AlertDialogTitle>
                              <AlertDialogDescription>
                                {canvasContext.title
                                  ? t('deleteCanvasConfirmWithTitle', { title: canvasContext.title })
                                  : t('deleteCanvasConfirm')}
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel>{tc('cancel')}</AlertDialogCancel>
                              <AlertDialogAction variant="destructive" onClick={deleteCurrentCanvas}>
                                {t('moveToTrash')}
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      ) : null}

                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button variant="outline" disabled={busy}>
                            {activeAction === 'clear-canvases'
                              ? <Spinner data-icon="inline-start" />
                              : <DatabaseIcon data-icon="inline-start" />}
                            {isWeb ? t('allCanvases') : t('allLocalCanvases')}
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>{isWeb ? t('clearAllConfirmTitle') : t('clearAllLocalConfirmTitle')}</AlertDialogTitle>
                            <AlertDialogDescription>
                              {isWeb
                                ? t('clearAllDescWeb')
                                : t('clearAllDescDesktop')}
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>{tc('cancel')}</AlertDialogCancel>
                            <AlertDialogAction variant="destructive" onClick={clearAllCanvases}>
                              {t('confirmClear')}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>

                      <AlertDialog open={settingsResetOpen} onOpenChange={handleSettingsResetOpenChange}>
                        <AlertDialogTrigger asChild>
                          <Button variant="outline" disabled={busy}>
                            {activeAction === 'reset-settings'
                              ? <Spinner data-icon="inline-start" />
                              : <RotateCcwIcon data-icon="inline-start" />}
                            {t('resetSettings')}
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>{isWeb ? t('resetSettingsConfirmTitleWeb') : t('resetSettingsConfirmTitle')}</AlertDialogTitle>
                            <AlertDialogDescription>
                              {isWeb
                                ? t('resetSettingsDescWeb')
                                : t('resetSettingsDescDesktop')}
                            </AlertDialogDescription>
                          </AlertDialogHeader>

                          {isWeb ? (
                            <>
                              <Alert variant="destructive">
                                <CircleAlertIcon />
                                <AlertTitle>{t('willDeleteTitle')}</AlertTitle>
                                <AlertDescription>
                                  {t('settingsDeleteDesc')}
                                </AlertDescription>
                              </Alert>

                              <Field orientation="horizontal">
                                <Checkbox
                                  id="settings-reset-acknowledgement"
                                  checked={settingsResetAcknowledged}
                                  onCheckedChange={checked => setSettingsResetAcknowledged(checked === true)}
                                />
                                <FieldLabel htmlFor="settings-reset-acknowledgement">
                                  {t('settingsAck')}
                                </FieldLabel>
                              </Field>

                              <Field>
                                <FieldLabel htmlFor="settings-reset-phrase">
                                  {t('typeToConfirm', { phrase: SETTINGS_RESET_PHRASE })}
                                </FieldLabel>
                                <Input
                                  id="settings-reset-phrase"
                                  value={settingsResetPhrase}
                                  onChange={event => setSettingsResetPhrase(event.target.value)}
                                  autoComplete="off"
                                  placeholder={SETTINGS_RESET_PHRASE}
                                />
                                <FieldDescription>
                                  {t('typeConfirmHint')}
                                </FieldDescription>
                              </Field>
                            </>
                          ) : null}

                          <AlertDialogFooter>
                            <AlertDialogCancel>{tc('cancel')}</AlertDialogCancel>
                            <AlertDialogAction
                              variant="destructive"
                              disabled={isWeb && (!settingsResetAcknowledged || settingsResetPhrase !== SETTINGS_RESET_PHRASE)}
                              onClick={resetSettings}
                            >
                              {t('confirmReset')}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                  </AccordionContent>
                </AccordionItem>

                {!mobile && !isWeb ? (
                  <AccordionItem value="level-4">
                    <AccordionTrigger>
                      <span className="flex items-center gap-2">
                        <Badge variant="destructive">{t('level', { n: 4 })}</Badge>
                        {t('level4Title')}
                        <Badge variant="destructive">{t('level4Risk')}</Badge>
                      </span>
                    </AccordionTrigger>
                    <AccordionContent className="flex flex-col gap-3">
                      <Alert variant="destructive">
                        <CircleAlertIcon />
                        <AlertTitle>{t('permanentlyClearsTitle')}</AlertTitle>
                        <AlertDescription>
                          {t('level4Clears')}
                        </AlertDescription>
                      </Alert>
                      <Alert>
                        <InfoIcon />
                        <AlertTitle>{t('notClearsTitle')}</AlertTitle>
                        <AlertDescription>
                          {t('level4Keeps')}
                        </AlertDescription>
                      </Alert>
                      <div className="flex flex-wrap gap-2">
                        <Button variant="outline" onClick={exportFullBackup} disabled={busy}>
                          {activeAction === 'export-backup'
                            ? <Spinner data-icon="inline-start" />
                            : <ArchiveIcon data-icon="inline-start" />}
                          {t('exportBackup')}
                        </Button>
                        <AlertDialog open={databaseResetOpen} onOpenChange={handleDatabaseResetOpenChange}>
                          <AlertDialogTrigger asChild>
                            <Button variant="destructive" disabled={busy}>
                              {activeAction === 'reset-database'
                                ? <Spinner data-icon="inline-start" />
                                : <DatabaseIcon data-icon="inline-start" />}
                              {t('goToDbDelete')}
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>{t('deleteDbConfirmTitle')}</AlertDialogTitle>
                              <AlertDialogDescription>
                                {t('deleteDbConfirmDesc')}
                              </AlertDialogDescription>
                            </AlertDialogHeader>

                            <Alert variant="destructive">
                              <CircleAlertIcon />
                              <AlertTitle>{t('willDeleteTitle')}</AlertTitle>
                              <AlertDescription>
                                {t('dbDeleteDesc')}
                              </AlertDescription>
                            </Alert>

                            <Field orientation="horizontal">
                              <Checkbox
                                id="database-reset-acknowledgement"
                                checked={databaseResetAcknowledged}
                                onCheckedChange={checked => setDatabaseResetAcknowledged(checked === true)}
                              />
                              <FieldLabel htmlFor="database-reset-acknowledgement">
                                {t('dbAck')}
                              </FieldLabel>
                            </Field>

                            <Field>
                              <FieldLabel htmlFor="database-reset-phrase">
                                {t('typeToConfirm', { phrase: DATABASE_RESET_PHRASE })}
                              </FieldLabel>
                              <Input
                                id="database-reset-phrase"
                                value={databaseResetPhrase}
                                onChange={event => setDatabaseResetPhrase(event.target.value)}
                                autoComplete="off"
                                placeholder={DATABASE_RESET_PHRASE}
                              />
                              <FieldDescription>
                                {t('typeConfirmHint')}
                              </FieldDescription>
                            </Field>

                            <AlertDialogFooter>
                              <AlertDialogCancel>{tc('cancel')}</AlertDialogCancel>
                              <AlertDialogAction
                                variant="destructive"
                                disabled={!databaseResetAcknowledged || databaseResetPhrase !== DATABASE_RESET_PHRASE}
                                onClick={resetLocalDatabase}
                              >
                                {t('deleteAndRestart')}
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                ) : null}
              </Accordion>
            </CardContent>
          </Card>

          {isWeb ? (
            <Alert>
              <InfoIcon />
              <AlertTitle>{t('webOnlyTitle')}</AlertTitle>
              <AlertDescription>
                {t('webOnlyDesc')}
              </AlertDescription>
            </Alert>
          ) : null}
        </CardContent>

        <CardFooter className="flex flex-wrap justify-between gap-2">
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" size="sm" onClick={() => void copyErrorDetails()}>
              <ClipboardIcon data-icon="inline-start" />
              {copied ? t('copied') : t('copyErrorInfo')}
            </Button>
            <Button variant="ghost" size="sm" onClick={reportGitHubIssue} disabled={busy}>
              {activeAction === 'report-issue'
                ? <Spinner data-icon="inline-start" />
                : <BugIcon data-icon="inline-start" />}
              {t('reportIssue')}
            </Button>
          </div>
        </CardFooter>
      </Card>
    </main>
  )
}
