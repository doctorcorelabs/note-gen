export const DEFAULT_MUSE_SHARED_FOLDER = 'D:\\NoteGenJobs\\shared'
export const DEFAULT_MUSE_TARGET_FOLDER = 'Muse Generate'
export const MUSE_POLL_INTERVAL_MS = 5000

export const MUSE_OUTPUT_TYPES = [
  'materi',
  'gambar',
  'flow',
  'diagram',
  'visualisasi',
] as const

export type MuseOutputType = (typeof MUSE_OUTPUT_TYPES)[number]
export type MuseJobType = MuseOutputType | 'deep' | 'chat'

export const MUSE_OUTPUT_TYPE_LABELS: Record<MuseJobType, string> = {
  materi: 'Materi',
  gambar: 'Gambar',
  flow: 'Flowchart',
  diagram: 'Diagram',
  visualisasi: 'Visualisasi',
  deep: 'Deep Generate',
  chat: 'Chat',
}

export type MuseJobStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'ready-to-resume'
  | 'done'
  | 'failed'
  | 'imported'

export interface MuseEndpointConfig {
  baseUrl: string
  model: string
  keyRef: string
}

export interface MuseAccountReadiness {
  sshAccess: boolean
  sharedFolderAccess: boolean
  localMcpReady: boolean
}

export interface MuseAccount {
  id: string
  label: string
  accessNote: string
  localMcpLabel?: string
  endpoint?: MuseEndpointConfig
  ready: boolean
  readinessChecks: MuseAccountReadiness
  lastSeenAt?: string
}

export interface MuseRegistryState {
  sharedFolder: string
  activeAccountId: string
  accounts: MuseAccount[]
}

export interface SharedAccountSummaryPayload {
  id: string
  label: string
  accessNote: string
  localMcpLabel?: string
  ready: boolean
  lastSeenAt?: string
  hasEndpoint: boolean
  endpointModel?: string
}

export interface MuseStatusHistoryEntry {
  at: string
  accountId: string
  event: string
  note: string
}

export type MuseDeepStageState = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

export interface MuseDeepStageStatus {
  id: string
  label: string
  status: MuseDeepStageState | string
  startedAt?: string | null
  finishedAt?: string | null
  note?: string | null
  checkpointFile?: string | null
}

export interface MuseJobSnapshot {
  id: string
  createdAt: string
  requestedByAccountId: string
  type: MuseJobType
  title: string
  targetFolder: string
  prompt: string
  protocolVersion: number
  status: MuseJobStatus
  claimedBy: string | null
  claimedAt: string | null
  leaseUntil: string | null
  heartbeatAt: string | null
  leaseExpired: boolean
  leaseRemainingSeconds: number | null
  canTakeOver: boolean
  checkpointSummary: string
  hasResult: boolean
  resultStatus: string | null
  message: string | null
  importedArticlePath: string | null
  jobDir: string
  history: MuseStatusHistoryEntry[]
  topic?: string
  purpose?: string
  depth?: string
  language?: string
  stages?: MuseDeepStageStatus[]
  currentStage?: string | null
  progressPercent?: number
  hasPackageManifest?: boolean
  importedPackageDir?: string | null
  chatId?: string
  messageId?: string
  context?: {
    articlePath?: string
    selectionText?: string
    workspaceFolder?: string
  }
}

export interface MuseSharedInitResponse {
  sharedFolder: string
  protocolPath: string
  statePath: string
  accountsPath: string
  createdProtocol: boolean
  updatedProtocol?: boolean
  createdState: boolean
}

export interface MuseHandoffResponse {
  handoffPath: string
  protocolPath: string
  statePath: string
  releasedJobIds: string[]
  openJobIds: string[]
  resumeInstructions: string
}

export interface MuseJobImportResponse {
  jobId: string
  articleRelativePath: string
  articleAbsolutePath: string
  copiedAssets: string[]
}

export interface MuseEndpointTestResponse {
  ok: boolean
  status: number
  message: string
  modelCount: number | null
}

export interface MuseResultAsset {
  file: string
  alt?: string
}

export interface MuseResultContract {
  id: string
  status: 'done' | 'failed'
  finishedAt?: string
  articleFile?: string
  assets: MuseResultAsset[]
  message?: string
}

const ACCOUNT_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function createDefaultSeedAccount(): MuseAccount {
  return {
    id: 'muse-utama',
    label: 'Muse utama',
    accessNote: 'Akses SSH ke Windows ini dan ruang kerja bersama.',
    ready: true,
    readinessChecks: {
      sshAccess: true,
      sharedFolderAccess: true,
      localMcpReady: false,
    },
  }
}

export function createDefaultMuseRegistry(): MuseRegistryState {
  return {
    sharedFolder: DEFAULT_MUSE_SHARED_FOLDER,
    activeAccountId: 'muse-utama',
    accounts: [createDefaultSeedAccount()],
  }
}

export function slugifyAccountId(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || 'muse-akun'
}

export function validateAccountSlug(raw: string): string | null {
  const value = raw.trim()
  if (!value) return 'ID akun wajib diisi'
  if (value.length > 64) return 'ID akun maksimal 64 karakter'
  if (!ACCOUNT_SLUG_PATTERN.test(value)) {
    return 'ID akun hanya boleh huruf kecil, angka, hyphen, dan underscore (diawali huruf/angka)'
  }
  return null
}

export function validateSharedFolderPath(raw: string): string | null {
  const value = raw.trim()
  if (!value) return 'Folder ruang bersama wajib diisi'
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return 'Path folder ruang bersama mengandung karakter kontrol tidak valid'
  }
  const isWindowsAbs = /^[a-zA-Z]:[\\/]/.test(value)
  const isUnixAbs = value.startsWith('/')
  if (!isWindowsAbs && !isUnixAbs) {
    return 'Folder ruang bersama harus berupa path absolut (contoh: D:\\NoteGenJobs\\shared)'
  }
  const segments = value.replace(/\\/g, '/').split('/')
  if (segments.some((segment) => segment === '..')) {
    return 'Folder ruang bersama tidak boleh mengandung traversal (..)'
  }
  return null
}

export function validateTargetFolderPath(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return 'Folder tujuan mengandung karakter kontrol tidak valid'
  }
  if (value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:/.test(value)) {
    return 'Folder tujuan harus berupa path relatif di dalam workspace'
  }
  const segments = value.replace(/\\/g, '/').split('/')
  if (segments.some((segment) => segment === '..')) {
    return 'Folder tujuan tidak boleh mengandung traversal (..)'
  }
  if (/[<>:"|?*]/.test(value)) {
    return 'Folder tujuan mengandung karakter nama folder yang tidak valid'
  }
  return null
}

export function validateEndpointInputs(baseUrl: string, model: string): string | null {
  const cleanUrl = baseUrl.trim()
  const cleanModel = model.trim()
  if (!cleanUrl && !cleanModel) return null
  if (!cleanUrl) return 'Base URL endpoint wajib diisi jika model diisi'
  if (!cleanModel) return 'Nama model endpoint wajib diisi jika Base URL diisi'
  try {
    const parsed = new URL(cleanUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'Base URL endpoint harus memakai http:// atau https://'
    }
  } catch {
    return 'Format Base URL endpoint tidak valid'
  }
  return null
}

export function buildKeyRefForAccount(accountId: string): string {
  const safeSlug = accountId.trim().replace(/[^a-zA-Z0-9._-]/g, '-')
  return `muse-${safeSlug || 'account'}`
}

function normalizeEndpoint(raw: unknown, accountId: string): MuseEndpointConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const baseUrl = typeof record.baseUrl === 'string' ? record.baseUrl.trim() : ''
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  if (!baseUrl || !model) return undefined
  const rawKeyRef = typeof record.keyRef === 'string' ? record.keyRef.trim() : ''
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    model,
    keyRef: rawKeyRef || buildKeyRefForAccount(accountId),
  }
}

function normalizeReadinessChecks(raw: unknown, readyFallback: boolean): MuseAccountReadiness {
  if (!raw || typeof raw !== 'object') {
    return {
      sshAccess: readyFallback,
      sharedFolderAccess: readyFallback,
      localMcpReady: false,
    }
  }
  const record = raw as Record<string, unknown>
  return {
    sshAccess: Boolean(record.sshAccess),
    sharedFolderAccess: Boolean(record.sharedFolderAccess),
    localMcpReady: Boolean(record.localMcpReady),
  }
}

export function normalizeMuseRegistry(raw: unknown): MuseRegistryState {
  const fallback = createDefaultMuseRegistry()
  if (!raw || typeof raw !== 'object') {
    return fallback
  }

  const record = raw as Record<string, unknown>
  const rawShared = typeof record.sharedFolder === 'string' ? record.sharedFolder.trim() : ''
  const sharedFolder =
    rawShared && validateSharedFolderPath(rawShared) === null
      ? rawShared
      : DEFAULT_MUSE_SHARED_FOLDER

  const rawAccounts = Array.isArray(record.accounts) ? record.accounts : []
  const accounts: MuseAccount[] = []
  const seen = new Set<string>()

  for (const item of rawAccounts) {
    if (!item || typeof item !== 'object') continue
    const acc = item as Record<string, unknown>
    const id = typeof acc.id === 'string' ? acc.id.trim().toLowerCase() : ''
    if (!id || validateAccountSlug(id) !== null || seen.has(id)) continue
    seen.add(id)
    const label =
      typeof acc.label === 'string' && acc.label.trim() ? acc.label.trim() : id
    const accessNote = typeof acc.accessNote === 'string' ? acc.accessNote.trim() : ''
    const localMcpLabel =
      typeof acc.localMcpLabel === 'string' && acc.localMcpLabel.trim()
        ? acc.localMcpLabel.trim()
        : undefined
    const ready = typeof acc.ready === 'boolean' ? acc.ready : false
    const readinessChecks = normalizeReadinessChecks(acc.readinessChecks, ready)
    const lastSeenAt =
      typeof acc.lastSeenAt === 'string' && acc.lastSeenAt.trim()
        ? acc.lastSeenAt.trim()
        : undefined
    const endpoint = normalizeEndpoint(acc.endpoint, id)

    // Intentionally omit any deprecated routing fields (priority, capabilities, enabled, jobFolder).
    accounts.push({
      id,
      label,
      accessNote,
      localMcpLabel,
      endpoint,
      ready,
      readinessChecks,
      lastSeenAt,
    })
  }

  if (accounts.length === 0) {
    accounts.push(createDefaultSeedAccount())
  }

  const rawActiveId =
    typeof record.activeAccountId === 'string' ? record.activeAccountId.trim().toLowerCase() : ''
  const activeAccountId = accounts.some((acc) => acc.id === rawActiveId)
    ? rawActiveId
    : accounts[0].id

  return {
    sharedFolder,
    activeAccountId,
    accounts,
  }
}

export function toSharedAccountSummary(account: MuseAccount): SharedAccountSummaryPayload {
  return {
    id: account.id,
    label: account.label,
    accessNote: account.accessNote,
    localMcpLabel: account.localMcpLabel,
    ready: account.ready,
    lastSeenAt: account.lastSeenAt,
    hasEndpoint: Boolean(account.endpoint?.baseUrl && account.endpoint?.model),
    endpointModel: account.endpoint?.model,
  }
}

export function canUseFastEndpoint(
  account: MuseAccount | undefined,
  jobType: MuseOutputType
): boolean {
  if (!account || jobType === 'gambar') return false
  return Boolean(account.endpoint?.baseUrl.trim() && account.endpoint?.model.trim())
}

export function shouldPollSharedJobs(isPanelOpen: boolean, jobs: MuseJobSnapshot[]): boolean {
  if (!isPanelOpen) return false
  return jobs.some((job) => job.status !== 'imported')
}

export function formatLeaseStatus(job: MuseJobSnapshot): {
  label: string
  tone: 'active' | 'expired' | 'none'
} {
  if (job.status !== 'claimed' && job.status !== 'running') {
    return { label: 'Tanpa lease aktif', tone: 'none' }
  }
  if (job.leaseExpired) {
    return { label: 'Lease kedaluwarsa (bisa diambil alih)', tone: 'expired' }
  }
  if (job.leaseRemainingSeconds === null) {
    return { label: 'Lease aktif', tone: 'active' }
  }
  const remaining = Math.max(0, job.leaseRemainingSeconds)
  const minutes = Math.floor(remaining / 60)
  const seconds = remaining % 60
  if (minutes >= 1) {
    return { label: `Sisa lease ${minutes}m ${seconds}d`, tone: 'active' }
  }
  return { label: `Sisa lease ${seconds}d`, tone: 'active' }
}

export function parseMuseResultJson(raw: string): {
  ok: boolean
  result?: MuseResultContract
  error?: string
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'Format JSON result.json tidak valid' }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'result.json harus berupa objek JSON' }
  }
  const record = parsed as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) {
    return { ok: false, error: 'Field id wajib ada pada result.json' }
  }
  const status = record.status
  if (status !== 'done' && status !== 'failed') {
    return { ok: false, error: 'Field status pada result.json harus "done" atau "failed"' }
  }
  const articleFile =
    typeof record.articleFile === 'string' && record.articleFile.trim()
      ? record.articleFile.trim()
      : undefined
  const message =
    typeof record.message === 'string' && record.message.trim()
      ? record.message.trim()
      : undefined
  const finishedAt =
    typeof record.finishedAt === 'string' && record.finishedAt.trim()
      ? record.finishedAt.trim()
      : undefined

  const assets: MuseResultAsset[] = []
  if (Array.isArray(record.assets)) {
    for (const item of record.assets) {
      if (!item || typeof item !== 'object') continue
      const assetObj = item as Record<string, unknown>
      const file = typeof assetObj.file === 'string' ? assetObj.file.trim() : ''
      if (!file) continue
      if (file.startsWith('/') || file.startsWith('\\') || /^[a-zA-Z]:/.test(file)) {
        return { ok: false, error: `Path aset harus relatif di folder result: ${file}` }
      }
      if (file.replace(/\\/g, '/').split('/').some((part) => part === '..')) {
        return { ok: false, error: `Path aset mengandung traversal tidak diizinkan: ${file}` }
      }
      const alt = typeof assetObj.alt === 'string' ? assetObj.alt.trim() : undefined
      assets.push({ file, alt })
    }
  }

  return {
    ok: true,
    result: {
      id,
      status,
      finishedAt,
      articleFile,
      assets,
      message,
    },
  }
}

export function canImportJob(job: MuseJobSnapshot): boolean {
  if (job.status === 'imported') return false
  if (job.type === 'chat') return false
  return job.status === 'done' || (job.hasResult && job.resultStatus === 'done')
}

export function canReleaseJobClaim(job: MuseJobSnapshot): boolean {
  return job.status === 'claimed' || job.status === 'running'
}
