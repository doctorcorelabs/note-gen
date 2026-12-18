'use client'

import { useEffect, useMemo, useState } from 'react'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { openPath } from '@tauri-apps/plugin-opener'
import { useTranslations } from 'next-intl'
import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Copy,
  Download,
  FileText,
  FolderCog,
  FolderOpen,
  History,
  KeyRound,
  Layers,
  Loader2,
  MinusCircle,
  Package,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Unlock,
  Users,
  X,
  XCircle,
  Zap,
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
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/hooks/use-toast'
import {
  canImportJob,
  canReleaseJobClaim,
  canUseFastEndpoint,
  DEFAULT_MUSE_TARGET_FOLDER,
  formatLeaseStatus,
  MUSE_OUTPUT_TYPE_LABELS,
  MUSE_OUTPUT_TYPES,
  MUSE_POLL_INTERVAL_MS,
  shouldPollSharedJobs,
  type MuseAccount,
  type MuseDeepStageStatus,
  type MuseJobSnapshot,
  type MuseJobStatus,
  type MuseOutputType,
} from '@/lib/muse-continuity'
import {
  computeDeepStageProgress,
  DEEP_DEPTHS,
  DEEP_LANGUAGES,
  DEEP_PURPOSES,
  isDeepPackageJob,
  validateDeepJobForm,
  type MuseDeepDepth,
  type MuseDeepPurpose,
} from '@/lib/muse-deep'
import { openImportedMuseArticle } from '@/lib/muse-open-article'
import { useMuseStore } from '@/stores/muse'
import { MuseAccountDialog } from './muse-account-dialog'
import { MuseConnectorsSection } from './muse-connectors-section'
import { MuseHandoffDialog } from './muse-handoff-dialog'

function getStatusBadgeClass(status: MuseJobStatus): string {
  switch (status) {
    case 'done':
      return 'bg-emerald-600 text-white hover:bg-emerald-600'
    case 'imported':
      return 'bg-blue-600 text-white hover:bg-blue-600'
    case 'running':
    case 'claimed':
      return 'bg-amber-600 text-white hover:bg-amber-600'
    case 'ready-to-resume':
      return 'bg-violet-600 text-white hover:bg-violet-600'
    case 'failed':
      return 'bg-destructive text-destructive-foreground hover:bg-destructive'
    default:
      return ''
  }
}

function renderStageStatusIcon(status: string) {
  switch (status.toLowerCase()) {
    case 'done':
      return <CheckCircle2 className="size-3 shrink-0 text-emerald-600" />
    case 'running':
      return <Loader2 className="size-3 shrink-0 animate-spin text-amber-600" />
    case 'failed':
      return <XCircle className="size-3 shrink-0 text-destructive" />
    case 'skipped':
      return <MinusCircle className="size-3 shrink-0 text-muted-foreground" />
    default:
      return <Circle className="size-3 shrink-0 text-muted-foreground/50" />
  }
}

function getStageStatusTextClass(status: string): string {
  switch (status.toLowerCase()) {
    case 'done':
      return 'text-foreground'
    case 'running':
      return 'font-medium text-amber-700 dark:text-amber-300'
    case 'failed':
      return 'font-medium text-destructive'
    case 'skipped':
      return 'text-muted-foreground line-through'
    default:
      return 'text-muted-foreground'
  }
}

export function MusePanel({ isActive }: { isActive: boolean }) {
  const tDeep = useTranslations('museDeep')
  const { toast } = useToast()
  const sharedFolder = useMuseStore((state) => state.sharedFolder)
  const activeAccountId = useMuseStore((state) => state.activeAccountId)
  const accounts = useMuseStore((state) => state.accounts)
  const loaded = useMuseStore((state) => state.loaded)
  const jobs = useMuseStore((state) => state.jobs)
  const jobsLoading = useMuseStore((state) => state.jobsLoading)
  const jobsError = useMuseStore((state) => state.jobsError)
  const keyExistsByAccount = useMuseStore((state) => state.keyExistsByAccount)
  const lastHandoff = useMuseStore((state) => state.lastHandoff)

  const loadRegistry = useMuseStore((state) => state.loadRegistry)
  const setSharedFolder = useMuseStore((state) => state.setSharedFolder)
  const initSharedWorkspace = useMuseStore((state) => state.initSharedWorkspace)
  const saveAccount = useMuseStore((state) => state.saveAccount)
  const deleteAccount = useMuseStore((state) => state.deleteAccount)
  const switchActiveAccount = useMuseStore((state) => state.switchActiveAccount)
  const clearLastHandoff = useMuseStore((state) => state.clearLastHandoff)
  const refreshJobs = useMuseStore((state) => state.refreshJobs)
  const createSharedJob = useMuseStore((state) => state.createSharedJob)
  const createDeepJob = useMuseStore((state) => state.createDeepJob)
  const generateViaEndpoint = useMuseStore((state) => state.generateViaEndpoint)
  const releaseJobClaim = useMuseStore((state) => state.releaseJobClaim)
  const importJobResult = useMuseStore((state) => state.importJobResult)
  const importDeepPackage = useMuseStore((state) => state.importDeepPackage)
  const testAccountEndpoint = useMuseStore((state) => state.testAccountEndpoint)

  const [subTab, setSubTab] = useState<'jobs' | 'connectors' | 'accounts'>('jobs')
  const [composeMode, setComposeMode] = useState<'deep' | 'quick'>('deep')

  const [deepTopic, setDeepTopic] = useState('')
  const [deepPurpose, setDeepPurpose] = useState<MuseDeepPurpose>('koas')
  const [deepDepth, setDeepDepth] = useState<MuseDeepDepth>('standar')
  const [deepLanguage, setDeepLanguage] = useState('id')
  const [deepTargetFolder, setDeepTargetFolder] = useState(DEFAULT_MUSE_TARGET_FOLDER)
  const [deepNotes, setDeepNotes] = useState('')
  const [submittingDeepJob, setSubmittingDeepJob] = useState(false)

  const [outputType, setOutputType] = useState<MuseOutputType>('materi')
  const [title, setTitle] = useState('')
  const [targetFolder, setTargetFolder] = useState(DEFAULT_MUSE_TARGET_FOLDER)
  const [prompt, setPrompt] = useState('')
  const [submittingJob, setSubmittingJob] = useState(false)
  const [runningFastEndpoint, setRunningFastEndpoint] = useState(false)
  const [importingJobId, setImportingJobId] = useState<string | null>(null)

  const [sharedFolderDraft, setSharedFolderDraft] = useState(sharedFolder)
  const [initializingShared, setInitializingShared] = useState(false)
  const [testingAccountId, setTestingAccountId] = useState<string | null>(null)

  const [accountDialogOpen, setAccountDialogOpen] = useState(false)
  const [editingAccount, setEditingAccount] = useState<MuseAccount | null>(null)
  const [handoffDialogOpen, setHandoffDialogOpen] = useState(false)
  const [handoffPreselectedId, setHandoffPreselectedId] = useState<string | null>(null)
  const [releaseCandidate, setReleaseCandidate] = useState<MuseJobSnapshot | null>(null)
  const [expandedHistoryJobId, setExpandedHistoryJobId] = useState<string | null>(null)
  const [copiedBanner, setCopiedBanner] = useState(false)

  useEffect(() => {
    if (!loaded) {
      void loadRegistry()
    }
  }, [loaded, loadRegistry])

  useEffect(() => {
    setSharedFolderDraft(sharedFolder)
  }, [sharedFolder])

  const activeAccount = useMemo(
    () => accounts.find((acc) => acc.id === activeAccountId) ?? accounts[0],
    [accounts, activeAccountId]
  )

  const pollingActive = shouldPollSharedJobs(isActive, jobs)

  useEffect(() => {
    if (!isActive || !loaded) return
    void refreshJobs()
  }, [isActive, loaded, refreshJobs])

  useEffect(() => {
    if (!pollingActive) return
    const timer = window.setInterval(() => {
      void refreshJobs()
    }, MUSE_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [pollingActive, refreshJobs])

  const fastEndpointAvailable = canUseFastEndpoint(activeAccount, outputType)

  const handleCreateDeepJob = async () => {
    const validation = validateDeepJobForm({
      topic: deepTopic,
      purpose: deepPurpose,
      depth: deepDepth,
      language: deepLanguage,
      targetFolder: deepTargetFolder,
      notes: deepNotes,
    })
    if (!validation.valid) {
      toast({
        title: tDeep('form.failedTitle'),
        description: validation.error,
        variant: 'destructive',
      })
      return
    }
    setSubmittingDeepJob(true)
    try {
      const created = await createDeepJob({
        topic: deepTopic,
        purpose: deepPurpose,
        depth: deepDepth,
        language: deepLanguage,
        targetFolder: deepTargetFolder,
        notes: deepNotes,
      })
      setDeepTopic('')
      setDeepNotes('')
      toast({
        title: tDeep('form.createdTitle'),
        description: tDeep('form.createdDesc', { id: created.id }),
      })
    } catch (error) {
      toast({
        title: tDeep('form.failedTitle'),
        description: String(error),
        variant: 'destructive',
      })
    } finally {
      setSubmittingDeepJob(false)
    }
  }

  const handleQueueGenerate = async () => {
    if (!title.trim() || !prompt.trim()) {
      toast({
        title: 'Lengkapi judul dan prompt',
        description: 'Judul artikel tujuan dan prompt wajib diisi.',
        variant: 'destructive',
      })
      return
    }
    setSubmittingJob(true)
    try {
      const created = await createSharedJob({
        type: outputType,
        title,
        targetFolder,
        prompt,
      })
      setTitle('')
      setPrompt('')
      toast({
        title: 'Job masuk antrean bersama',
        description: `${created.id} menunggu diproses di ruang bersama.`,
      })
    } catch (error) {
      toast({
        title: 'Gagal membuat job bersama',
        description: String(error),
        variant: 'destructive',
      })
    } finally {
      setSubmittingJob(false)
    }
  }

  const handleEndpointGenerate = async () => {
    if (!title.trim() || !prompt.trim()) {
      toast({
        title: 'Lengkapi judul dan prompt',
        description: 'Judul artikel tujuan dan prompt wajib diisi.',
        variant: 'destructive',
      })
      return
    }
    setRunningFastEndpoint(true)
    try {
      const imported = await generateViaEndpoint({
        type: outputType,
        title,
        targetFolder,
        prompt,
      })
      setTitle('')
      setPrompt('')
      await openImportedMuseArticle(imported.articleRelativePath)
      toast({
        title: 'Hasil endpoint cepat diimpor',
        description: `Artikel dibuka: ${imported.articleRelativePath}`,
      })
    } catch (error) {
      toast({
        title: 'Generate endpoint cepat gagal',
        description: String(error),
        variant: 'destructive',
      })
    } finally {
      setRunningFastEndpoint(false)
    }
  }

  const handleImportJob = async (job: MuseJobSnapshot) => {
    setImportingJobId(job.id)
    try {
      if (isDeepPackageJob(job)) {
        const imported = await importDeepPackage(job.id)
        await openImportedMuseArticle(imported.mainArticleRelativePath)
        const warningSuffix =
          imported.warnings.length > 0 ? ` (${imported.warnings.length} catatan canvas)` : ''
        toast({
          title: tDeep('jobs.packageImportedTitle'),
          description: `${tDeep('jobs.packageImportedDesc', {
            dir: imported.packageRelativeDir,
            files: imported.importedFiles.length,
            assets: imported.copiedAssets.length,
          })}${warningSuffix}`,
        })
      } else {
        const imported = await importJobResult(job.id)
        await openImportedMuseArticle(imported.articleRelativePath)
        toast({
          title: 'Hasil job berhasil diimpor',
          description: `${imported.articleRelativePath} (${imported.copiedAssets.length} aset disalin)`,
        })
      }
    } catch (error) {
      toast({
        title: isDeepPackageJob(job)
          ? tDeep('jobs.packageImportFailedTitle')
          : 'Gagal mengimpor hasil job',
        description: String(error),
        variant: 'destructive',
      })
    } finally {
      setImportingJobId(null)
    }
  }

  const handleConfirmReleaseClaim = async () => {
    if (!releaseCandidate) return
    const job = releaseCandidate
    setReleaseCandidate(null)
    try {
      await releaseJobClaim(job.id, 'Klaim dilepas manual dari panel Muse Generate.')
      toast({
        title: 'Klaim dilepas',
        description: `Job ${job.id} kini berstatus ready-to-resume.`,
      })
    } catch (error) {
      toast({
        title: 'Gagal melepas klaim',
        description: String(error),
        variant: 'destructive',
      })
    }
  }

  const handleOpenFolder = async (folderPath: string) => {
    try {
      await openPath(folderPath)
    } catch (error) {
      toast({
        title: 'Gagal membuka folder',
        description: String(error),
        variant: 'destructive',
      })
    }
  }

  const handlePickSharedFolder = async () => {
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: 'Pilih folder ruang kerja bersama Muse',
      })
      if (typeof selected === 'string' && selected.trim()) {
        setSharedFolderDraft(selected)
      }
    } catch (error) {
      toast({
        title: 'Gagal memilih folder',
        description: String(error),
        variant: 'destructive',
      })
    }
  }

  const handleSaveSharedFolder = async () => {
    try {
      await setSharedFolder(sharedFolderDraft)
      toast({
        title: 'Folder ruang bersama diperbarui',
        description: sharedFolderDraft.trim(),
      })
    } catch (error) {
      toast({
        title: 'Folder ruang bersama tidak valid',
        description: String(error),
        variant: 'destructive',
      })
    }
  }

  const handleInitShared = async () => {
    setInitializingShared(true)
    try {
      if (sharedFolderDraft.trim() !== sharedFolder) {
        await setSharedFolder(sharedFolderDraft)
      }
      const res = await initSharedWorkspace()
      toast({
        title: 'Ruang kerja bersama siap',
        description: `PROTOCOL.md dan STATE.md tersedia di ${res.sharedFolder}`,
      })
    } catch (error) {
      toast({
        title: 'Gagal menyiapkan ruang bersama',
        description: String(error),
        variant: 'destructive',
      })
    } finally {
      setInitializingShared(false)
    }
  }

  const handleTestExistingAccount = async (account: MuseAccount) => {
    if (!account.endpoint?.baseUrl) return
    setTestingAccountId(account.id)
    try {
      const result = await testAccountEndpoint(account.endpoint.baseUrl, account.endpoint.keyRef)
      toast({
        title: result.ok ? `Endpoint ${account.label} terhubung` : `Uji endpoint ${account.label} gagal`,
        description: result.message,
        variant: result.ok ? 'default' : 'destructive',
      })
    } catch (error) {
      toast({
        title: 'Uji endpoint gagal',
        description: String(error),
        variant: 'destructive',
      })
    } finally {
      setTestingAccountId(null)
    }
  }

  const handleDeleteAccount = async (account: MuseAccount) => {
    try {
      await deleteAccount(account.id)
      toast({ title: `Akun "${account.label}" dihapus` })
    } catch (error) {
      toast({
        title: 'Tidak dapat menghapus akun',
        description: String(error),
        variant: 'destructive',
      })
    }
  }

  const handleCopyHandoffBanner = async () => {
    if (!lastHandoff) return
    try {
      await writeText(lastHandoff.resumeInstructions)
      setCopiedBanner(true)
      window.setTimeout(() => setCopiedBanner(false), 2000)
    } catch {
      toast({
        title: 'Gagal menyalin instruksi',
        variant: 'destructive',
      })
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden p-2 text-xs">
      <div className="shrink-0 space-y-1.5 rounded-md border bg-muted/25 p-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Sparkles className="size-4 shrink-0 text-primary" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate font-semibold">
                  {activeAccount ? activeAccount.label : 'Muse utama'}
                </span>
                <Badge variant={activeAccount?.ready ? 'default' : 'outline'} className="h-4 px-1.5 text-[10px]">
                  {activeAccount?.ready ? 'Aktif & Siap' : 'Aktif'}
                </Badge>
              </div>
              <div className="truncate text-[10px] text-muted-foreground">
                ID: {activeAccount?.id || activeAccountId} | Ruang: {sharedFolder}
              </div>
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0 px-2 text-[11px]"
            onClick={() => {
              setHandoffPreselectedId(null)
              setHandoffDialogOpen(true)
            }}
          >
            <ArrowRightLeft className="mr-1 size-3" />
            Ganti akun aktif
          </Button>
        </div>
      </div>

      {lastHandoff ? (
        <div className="shrink-0 space-y-1.5 rounded-md border border-violet-500/40 bg-violet-500/10 p-2 text-[11px]">
          <div className="flex items-center justify-between gap-1">
            <span className="font-medium text-violet-800 dark:text-violet-200">
              Instruksi Handoff Terakhir ({lastHandoff.openJobIds.length} job terbuka)
            </span>
            <div className="flex items-center gap-1">
              <Button
                size="sm"
                variant="secondary"
                className="h-6 px-2 text-[10px]"
                onClick={() => void handleCopyHandoffBanner()}
              >
                {copiedBanner ? <Check className="mr-1 size-3" /> : <Copy className="mr-1 size-3" />}
                {copiedBanner ? 'Tersalin' : 'Salin'}
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="size-5"
                title="Tutup info handoff"
                onClick={clearLastHandoff}
              >
                <X className="size-3" />
              </Button>
            </div>
          </div>
          <p className="truncate text-[10px] text-muted-foreground">
            PROTOCOL: {lastHandoff.protocolPath}
          </p>
          <p className="truncate text-[10px] text-muted-foreground">
            STATE: {lastHandoff.statePath}
          </p>
        </div>
      ) : null}

      <Tabs
        value={subTab}
        onValueChange={(value) => setSubTab(value as 'jobs' | 'connectors' | 'accounts')}
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden"
      >
        <TabsList className="grid h-8 w-full shrink-0 grid-cols-3">
          <TabsTrigger value="jobs" className="px-1.5 text-[11px]">
            {tDeep('tabs.jobs')} ({jobs.length})
          </TabsTrigger>
          <TabsTrigger value="connectors" className="px-1.5 text-[11px]">
            <KeyRound className="mr-1 size-3" />
            {tDeep('tabs.connectors')}
          </TabsTrigger>
          <TabsTrigger value="accounts" className="px-1.5 text-[11px]">
            <Users className="mr-1 size-3" />
            {tDeep('tabs.accounts')} ({accounts.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="jobs" className="m-0 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
          <div className="shrink-0 space-y-2 rounded-md border bg-background p-2.5">
            <div className="grid grid-cols-2 gap-1 rounded-md bg-muted/50 p-0.5">
              <Button
                type="button"
                size="sm"
                variant={composeMode === 'deep' ? 'default' : 'ghost'}
                className="h-6 text-[11px]"
                onClick={() => setComposeMode('deep')}
              >
                <Layers className="mr-1 size-3" />
                {tDeep('mode.deep')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={composeMode === 'quick' ? 'default' : 'ghost'}
                className="h-6 text-[11px]"
                onClick={() => setComposeMode('quick')}
              >
                <Send className="mr-1 size-3" />
                {tDeep('mode.quick')}
              </Button>
            </div>

            {composeMode === 'deep' ? (
              <div className="space-y-2">
                <div className="space-y-1">
                  <Label htmlFor="muse-deep-topic" className="text-[11px]">
                    {tDeep('form.topic')}
                  </Label>
                  <Input
                    id="muse-deep-topic"
                    className="h-7 text-xs"
                    placeholder={tDeep('form.topicPlaceholder')}
                    value={deepTopic}
                    onChange={(event) => setDeepTopic(event.target.value)}
                  />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label className="text-[11px]">{tDeep('form.purpose')}</Label>
                    <Select
                      value={deepPurpose}
                      onValueChange={(value) => setDeepPurpose(value as MuseDeepPurpose)}
                    >
                      <SelectTrigger size="sm" className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DEEP_PURPOSES.map((item) => (
                          <SelectItem key={item} value={item}>
                            {tDeep(`purposes.${item}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <Label className="text-[11px]">{tDeep('form.depth')}</Label>
                    <Select
                      value={deepDepth}
                      onValueChange={(value) => setDeepDepth(value as MuseDeepDepth)}
                    >
                      <SelectTrigger size="sm" className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DEEP_DEPTHS.map((item) => (
                          <SelectItem key={item} value={item}>
                            {tDeep(`depths.${item}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label className="text-[11px]">{tDeep('form.language')}</Label>
                    <Select value={deepLanguage} onValueChange={setDeepLanguage}>
                      <SelectTrigger size="sm" className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DEEP_LANGUAGES.map((lang) => (
                          <SelectItem key={lang.id} value={lang.id}>
                            {lang.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="muse-deep-folder" className="text-[11px]">
                      {tDeep('form.targetFolder')}
                    </Label>
                    <Input
                      id="muse-deep-folder"
                      className="h-7 text-xs"
                      placeholder="Muse Generate"
                      value={deepTargetFolder}
                      onChange={(event) => setDeepTargetFolder(event.target.value)}
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="muse-deep-notes" className="text-[11px]">
                    {tDeep('form.notes')}
                  </Label>
                  <Textarea
                    id="muse-deep-notes"
                    rows={2}
                    className="text-xs"
                    placeholder={tDeep('form.notesPlaceholder')}
                    value={deepNotes}
                    onChange={(event) => setDeepNotes(event.target.value)}
                  />
                </div>

                <Button
                  type="button"
                  size="sm"
                  className="h-7 w-full text-xs"
                  disabled={submittingDeepJob}
                  onClick={() => void handleCreateDeepJob()}
                >
                  {submittingDeepJob ? (
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  ) : (
                    <Layers className="mr-1.5 size-3.5" />
                  )}
                  {tDeep('form.submit')}
                </Button>

                <p className="rounded bg-muted/40 px-2 py-1.5 text-[10px] leading-relaxed text-muted-foreground">
                  {tDeep('form.honestNote')}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label className="text-[11px]">Jenis Output</Label>
                    <Select
                      value={outputType}
                      onValueChange={(value) => setOutputType(value as MuseOutputType)}
                    >
                      <SelectTrigger size="sm" className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {MUSE_OUTPUT_TYPES.map((item) => (
                          <SelectItem key={item} value={item}>
                            {MUSE_OUTPUT_TYPE_LABELS[item]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="muse-target-folder" className="text-[11px]">
                      Folder Tujuan Workspace
                    </Label>
                    <Input
                      id="muse-target-folder"
                      className="h-7 text-xs"
                      placeholder="Muse Generate"
                      value={targetFolder}
                      onChange={(event) => setTargetFolder(event.target.value)}
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="muse-job-title" className="text-[11px]">
                    Judul Artikel Tujuan
                  </Label>
                  <Input
                    id="muse-job-title"
                    className="h-7 text-xs"
                    placeholder="mis. Arsitektur Kontinuitas Muse"
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="muse-job-prompt" className="text-[11px]">
                    Prompt Tugas
                  </Label>
                  <Textarea
                    id="muse-job-prompt"
                    rows={3}
                    className="text-xs"
                    placeholder="Jelaskan materi, struktur, diagram, atau ilustrasi yang diinginkan..."
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    className="h-7 flex-1 text-xs"
                    disabled={submittingJob || runningFastEndpoint}
                    onClick={() => void handleQueueGenerate()}
                  >
                    {submittingJob ? (
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    ) : (
                      <Send className="mr-1.5 size-3.5" />
                    )}
                    Generate (Antrean Bersama)
                  </Button>

                  {fastEndpointAvailable ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="h-7 text-xs"
                      disabled={submittingJob || runningFastEndpoint}
                      onClick={() => void handleEndpointGenerate()}
                    >
                      {runningFastEndpoint ? (
                        <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                      ) : (
                        <Zap className="mr-1.5 size-3.5" />
                      )}
                      Endpoint Cepat
                    </Button>
                  ) : null}
                </div>

                <p className="text-[10px] text-muted-foreground">
                  {outputType === 'gambar'
                    ? 'Output gambar selalu memakai jalur antrean job bersama agar aset dan checkpoint terjaga.'
                    : fastEndpointAvailable
                      ? `Endpoint cepat aktif (${activeAccount?.endpoint?.model}); hasilnya tetap dicatat sebagai job bersama.`
                      : 'Job masuk antrean bersama untuk akun aktif dan dapat dilanjutkan akun pengganti setelah handoff.'}
                </p>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between px-0.5">
            <div className="flex items-center gap-1.5">
              <span className="font-semibold">Daftar Job Bersama</span>
              {pollingActive ? (
                <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                  Polling 5d
                </Badge>
              ) : null}
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              disabled={jobsLoading}
              onClick={() => void refreshJobs()}
            >
              <RefreshCw className={`mr-1 size-3 ${jobsLoading ? 'animate-spin' : ''}`} />
              Refresh status
            </Button>
          </div>

          {jobsError ? (
            <div className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive">
              {jobsError}
            </div>
          ) : null}

          {jobs.length === 0 ? (
            <div className="rounded-md border border-dashed p-4 text-center text-[11px] text-muted-foreground">
              Belum ada job di ruang bersama ({sharedFolder}). Buat job pertama atau klik Siapkan ruang bersama di tab Akun.
            </div>
          ) : (
            <div className="space-y-2 pb-2">
              {jobs.map((job) => {
                const lease = formatLeaseStatus(job)
                const importReady = canImportJob(job)
                const releasable = canReleaseJobClaim(job)
                const historyOpen = expandedHistoryJobId === job.id
                const isDeep = isDeepPackageJob(job)
                const stagesList: MuseDeepStageStatus[] = job.stages ?? []
                const stageProgress = computeDeepStageProgress(stagesList)
                const displayPercent =
                  typeof job.progressPercent === 'number'
                    ? job.progressPercent
                    : stageProgress.percent

                return (
                  <div
                    key={job.id}
                    className="space-y-1.5 rounded-md border bg-background p-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-semibold">{job.title}</span>
                          {isDeep ? (
                            <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px]">
                              Deep
                            </Badge>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                          <span className="font-mono">{job.id}</span>
                          <span>|</span>
                          <span>{MUSE_OUTPUT_TYPE_LABELS[job.type] || job.type}</span>
                          {job.purpose ? (
                            <>
                              <span>|</span>
                              <span>{job.purpose}</span>
                            </>
                          ) : null}
                          {job.depth ? (
                            <>
                              <span>|</span>
                              <span>{job.depth}</span>
                            </>
                          ) : null}
                          <span>|</span>
                          <span>Folder: {job.targetFolder || '(root)'}</span>
                        </div>
                      </div>
                      <Badge className={`shrink-0 text-[10px] ${getStatusBadgeClass(job.status)}`}>
                        {job.status}
                      </Badge>
                    </div>

                    {stagesList.length > 0 ? (
                      <div className="space-y-1.5 rounded border bg-muted/20 p-2">
                        <div className="flex items-center justify-between gap-2 text-[10px]">
                          <span className="font-medium text-foreground">
                            {tDeep('jobs.stageProgress')}: {stageProgress.doneCount}/
                            {stageProgress.totalCount} ({displayPercent}%)
                          </span>
                          {stageProgress.currentStageLabel ? (
                            <span className="truncate text-muted-foreground">
                              {tDeep('jobs.currentStage')}: {stageProgress.currentStageLabel}
                            </span>
                          ) : null}
                        </div>
                        <Progress value={displayPercent} className="h-1.5" />
                        <div className="grid grid-cols-1 gap-0.5 pt-0.5">
                          {stagesList.map((stage) => (
                            <div
                              key={stage.id}
                              className="flex items-center justify-between gap-1.5 text-[10px]"
                            >
                              <div className="flex min-w-0 items-center gap-1.5">
                                {renderStageStatusIcon(stage.status)}
                                <span
                                  className={`truncate ${getStageStatusTextClass(stage.status)}`}
                                >
                                  {stage.label}
                                </span>
                              </div>
                              <span className="shrink-0 font-mono text-[9px] text-muted-foreground">
                                {stage.status}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                      <span>
                        Akun:{' '}
                        <strong className="text-foreground">
                          {job.claimedBy || `${job.requestedByAccountId} (belum diklaim)`}
                        </strong>
                      </span>
                      {lease.tone !== 'none' ? (
                        <span
                          className={`inline-flex items-center gap-1 ${
                            lease.tone === 'expired'
                              ? 'font-medium text-amber-600 dark:text-amber-400'
                              : ''
                          }`}
                        >
                          {lease.tone === 'expired' ? (
                            <AlertTriangle className="size-3" />
                          ) : (
                            <Clock className="size-3" />
                          )}
                          {lease.label}
                        </span>
                      ) : null}
                    </div>

                    {job.checkpointSummary ? (
                      <div className="rounded bg-muted/40 px-2 py-1.5">
                        <div className="text-[10px] font-medium text-muted-foreground">
                          Checkpoint terakhir:
                        </div>
                        <pre className="mt-0.5 max-h-20 overflow-y-auto whitespace-pre-wrap font-sans text-[11px] text-foreground/90">
                          {job.checkpointSummary}
                        </pre>
                      </div>
                    ) : null}

                    {job.message ? (
                      <div
                        className={`rounded px-2 py-1 text-[11px] ${
                          job.status === 'failed'
                            ? 'bg-destructive/10 text-destructive'
                            : 'bg-muted/30 text-muted-foreground'
                        }`}
                      >
                        {job.message}
                      </div>
                    ) : null}

                    {job.importedArticlePath ? (
                      <div className="flex items-center justify-between gap-2 rounded bg-blue-500/10 px-2 py-1 text-[11px] text-blue-700 dark:text-blue-300">
                        <span className="truncate">
                          {job.importedPackageDir
                            ? `${tDeep('jobs.packageFolder')}: ${job.importedPackageDir}`
                            : `Artikel: ${job.importedArticlePath}`}
                        </span>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-5 shrink-0 px-1.5 text-[10px]"
                          onClick={() => void openImportedMuseArticle(job.importedArticlePath!)}
                        >
                          <FileText className="mr-1 size-3" />
                          Buka
                        </Button>
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => void refreshJobs()}
                      >
                        <RefreshCw className="mr-1 size-3" />
                        Refresh
                      </Button>

                      {releasable ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[11px] text-amber-700 hover:text-amber-800 dark:text-amber-300"
                          onClick={() => setReleaseCandidate(job)}
                        >
                          <Unlock className="mr-1 size-3" />
                          Lepaskan klaim
                        </Button>
                      ) : null}

                      {importReady ? (
                        <Button
                          size="sm"
                          className="h-6 px-2 text-[11px]"
                          disabled={importingJobId === job.id}
                          onClick={() => void handleImportJob(job)}
                        >
                          {importingJobId === job.id ? (
                            <Loader2 className="mr-1 size-3 animate-spin" />
                          ) : isDeep ? (
                            <Package className="mr-1 size-3" />
                          ) : (
                            <Download className="mr-1 size-3" />
                          )}
                          {isDeep ? tDeep('jobs.importPackage') : 'Impor hasil'}
                        </Button>
                      ) : null}

                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => void handleOpenFolder(job.jobDir)}
                      >
                        <FolderOpen className="mr-1 size-3" />
                        Buka folder job
                      </Button>

                      {job.history.length > 0 ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ml-auto h-6 px-1.5 text-[10px] text-muted-foreground"
                          onClick={() =>
                            setExpandedHistoryJobId(historyOpen ? null : job.id)
                          }
                        >
                          <History className="mr-1 size-3" />
                          Riwayat ({job.history.length})
                        </Button>
                      ) : null}
                    </div>

                    {historyOpen ? (
                      <div className="space-y-1 rounded border bg-muted/20 p-2 text-[10px]">
                        {job.history.map((entry, idx) => (
                          <div key={`${entry.at}-${idx}`} className="flex flex-col">
                            <span className="font-medium">
                              [{entry.event}] {entry.accountId} - {entry.at}
                            </span>
                            {entry.note ? (
                              <span className="text-muted-foreground">{entry.note}</span>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </TabsContent>

        <TabsContent
          value="connectors"
          className="m-0 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5"
        >
          <MuseConnectorsSection />
        </TabsContent>

        <TabsContent value="accounts" className="m-0 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
          <div className="shrink-0 space-y-2 rounded-md border bg-background p-2.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold">Ruang Kerja Bersama (Satu Path untuk Semua Akun)</span>
            </div>
            <div className="flex gap-1.5">
              <Input
                className="h-7 text-xs"
                value={sharedFolderDraft}
                onChange={(event) => setSharedFolderDraft(event.target.value)}
                placeholder="D:\NoteGenJobs\shared"
              />
              <Button
                type="button"
                size="icon"
                variant="outline"
                className="size-7 shrink-0"
                title="Pilih folder shared"
                onClick={() => void handlePickSharedFolder()}
              >
                <FolderOpen className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 px-2 text-xs"
                disabled={sharedFolderDraft.trim() === sharedFolder}
                onClick={() => void handleSaveSharedFolder()}
              >
                Simpan
              </Button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                size="sm"
                className="h-7 text-xs"
                disabled={initializingShared}
                onClick={() => void handleInitShared()}
              >
                {initializingShared ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <FolderCog className="mr-1.5 size-3.5" />
                )}
                Siapkan ruang bersama
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                onClick={() => void handleOpenFolder(sharedFolder)}
              >
                <FolderOpen className="mr-1.5 size-3.5" />
                Buka folder shared
              </Button>
            </div>
            <p className="text-[10px] text-muted-foreground">
              Membuat folder jobs, handoffs, PROTOCOL.md, STATE.md, dan accounts.json bila belum ada.
            </p>
          </div>

          <div className="flex shrink-0 items-center justify-between px-0.5">
            <span className="font-semibold">Registry Akun Muse</span>
            <Button
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={() => {
                setEditingAccount(null)
                setAccountDialogOpen(true)
              }}
            >
              <Plus className="mr-1 size-3" />
              Tambah Akun
            </Button>
          </div>

          <div className="space-y-2">
            {accounts.map((account) => {
              const isCurrentActive = account.id === activeAccount?.id
              const hasKey = Boolean(keyExistsByAccount[account.id])
              return (
                <div
                  key={account.id}
                  className={`space-y-1.5 rounded-md border p-2.5 ${
                    isCurrentActive ? 'border-primary/50 bg-primary/5' : 'bg-background'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold">{account.label}</span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          ({account.id})
                        </span>
                        {isCurrentActive ? (
                          <Badge className="h-4 px-1.5 text-[10px]">Aktif</Badge>
                        ) : (
                          <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                            Tidak aktif
                          </Badge>
                        )}
                        <Badge
                          variant={account.ready ? 'secondary' : 'outline'}
                          className="h-4 px-1.5 text-[10px]"
                        >
                          {account.ready ? 'Siap' : 'Perlu persiapan'}
                        </Badge>
                      </div>
                      {account.accessNote ? (
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          {account.accessNote}
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                      <CheckCircle2
                        className={`size-3 ${
                          account.readinessChecks.sshAccess
                            ? 'text-emerald-600'
                            : 'text-muted-foreground/40'
                        }`}
                      />
                      SSH Windows
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <CheckCircle2
                        className={`size-3 ${
                          account.readinessChecks.sharedFolderAccess
                            ? 'text-emerald-600'
                            : 'text-muted-foreground/40'
                        }`}
                      />
                      Folder shared
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <CheckCircle2
                        className={`size-3 ${
                          account.readinessChecks.localMcpReady
                            ? 'text-emerald-600'
                            : 'text-muted-foreground/40'
                        }`}
                      />
                      Local MCP {account.localMcpLabel ? `(${account.localMcpLabel})` : '(opsional)'}
                    </span>
                  </div>

                  {account.endpoint ? (
                    <div className="flex flex-wrap items-center gap-2 rounded bg-muted/30 px-2 py-1 text-[10px]">
                      <span className="truncate font-mono">
                        Endpoint: {account.endpoint.baseUrl} | Model: {account.endpoint.model}
                      </span>
                      <Badge variant="outline" className="h-4 gap-1 px-1.5 text-[10px]">
                        <KeyRound className="size-2.5" />
                        {hasKey ? 'Key di Credential Manager' : 'Tanpa key'}
                      </Badge>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {!isCurrentActive ? (
                      <Button
                        size="sm"
                        variant="default"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => {
                          setHandoffPreselectedId(account.id)
                          setHandoffDialogOpen(true)
                        }}
                      >
                        <ArrowRightLeft className="mr-1 size-3" />
                        Aktifkan (Handoff)
                      </Button>
                    ) : null}

                    {account.endpoint ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[11px]"
                        disabled={testingAccountId === account.id}
                        onClick={() => void handleTestExistingAccount(account)}
                      >
                        {testingAccountId === account.id ? (
                          <Loader2 className="mr-1 size-3 animate-spin" />
                        ) : (
                          <PlugZap className="mr-1 size-3" />
                        )}
                        Test connection
                      </Button>
                    ) : null}

                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => {
                        setEditingAccount(account)
                        setAccountDialogOpen(true)
                      }}
                    >
                      <Pencil className="mr-1 size-3" />
                      Edit
                    </Button>

                    {!isCurrentActive && accounts.length > 1 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="ml-auto h-6 px-2 text-[11px] text-destructive hover:text-destructive"
                        onClick={() => void handleDeleteAccount(account)}
                      >
                        <Trash2 className="mr-1 size-3" />
                        Hapus
                      </Button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>

          <Separator />

          <div className="space-y-1 rounded-md border bg-muted/20 p-2.5 text-[11px] text-muted-foreground">
            <div className="font-semibold text-foreground">
              Persiapan Akun Muse Pengganti
            </div>
            <p>
              Akun Muse pengganti cukup memiliki akses SSH ke Windows ini untuk membaca PROTOCOL.md, STATE.md, dan folder jobs bersama, serta opsional token Local MCP sendiri dari Settings &gt; MCP (satu token per akun, izin write, batas folder).
            </p>
            <p>
              Panel ini tidak membuat atau menyimpan token Local MCP dan tidak mengekspos port 37422 keluar localhost.
            </p>
          </div>
        </TabsContent>
      </Tabs>

      <MuseAccountDialog
        open={accountDialogOpen}
        onOpenChange={setAccountDialogOpen}
        editingAccount={editingAccount}
        hasStoredKey={editingAccount ? Boolean(keyExistsByAccount[editingAccount.id]) : false}
        onSave={async (input) => {
          await saveAccount(input)
          toast({
            title: input.isEditing ? 'Akun Muse diperbarui' : 'Akun Muse ditambahkan',
          })
        }}
        onTestEndpoint={testAccountEndpoint}
      />

      <MuseHandoffDialog
        open={handoffDialogOpen}
        onOpenChange={setHandoffDialogOpen}
        activeAccount={activeAccount}
        accounts={accounts}
        initialTargetAccountId={handoffPreselectedId}
        onSwitchAccount={switchActiveAccount}
        onRequestAddAccount={() => {
          setEditingAccount(null)
          setAccountDialogOpen(true)
        }}
      />

      <AlertDialog
        open={Boolean(releaseCandidate)}
        onOpenChange={(open) => {
          if (!open) setReleaseCandidate(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Lepaskan Klaim Job Secara Paksa?</AlertDialogTitle>
            <AlertDialogDescription>
              Job {releaseCandidate?.id} ({releaseCandidate?.title}) saat ini diklaim oleh{' '}
              {releaseCandidate?.claimedBy || 'akun lain'}. Melepas klaim akan mengubah status menjadi ready-to-resume sehingga akun lain dapat mengambil alih. Pastikan akun sebelumnya sudah berhenti memproses job ini.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Batal</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleConfirmReleaseClaim()}>
              Ya, Lepaskan Klaim
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
