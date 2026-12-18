import { type MuseJobSnapshot, type MuseJobStatus } from './muse-continuity.ts'

export const MUSE_CHAT_POLL_INTERVAL_MS = 5000
export const MUSE_CHAT_MAX_PROMPT_BYTES = 64 * 1024
export const MUSE_CHAT_MAX_SELECTION_BYTES = 32 * 1024
export const MUSE_CHAT_MAX_REPLY_BYTES = 2 * 1024 * 1024
export const MUSE_CHAT_COLLAPSE_THRESHOLD_CHARS = 1800
export const MUSE_CHATBAR_ENABLED_STORE_KEY = 'museChatbarEnabled'

export type MuseChatMode = 'ask' | 'deep'

export interface MuseChatLastContext {
  articlePath?: string
  workspaceFolder?: string
}

export interface MuseChatMeta {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  protocolVersion: number
  messageCount: number
  lastJobId?: string | null
  lastContext?: MuseChatLastContext | null
  archived: boolean
}

export interface MuseChatMessageContextSummary {
  articlePath?: string
  hasSelection: boolean
}

export interface MuseChatMessage {
  seq: number
  messageId: string
  role: 'user' | 'muse'
  at: string
  jobId: string
  inReplyTo?: string | null
  accountId?: string | null
  contentMarkdown: string
  context?: MuseChatMessageContextSummary | null
}

export interface MuseChatJobContext {
  articlePath?: string
  selectionText?: string
  workspaceFolder?: string
}

export interface MuseChatSendResponse {
  chat: MuseChatMeta
  message: MuseChatMessage
  job: MuseJobSnapshot
}

export interface MuseChatPollResponse {
  chat: MuseChatMeta
  messages: MuseChatMessage[]
  jobs: MuseJobSnapshot[]
  importedMessageIds: string[]
  importErrors: string[]
  pendingChatJobsCount: number
  activeChatJobsCount: number
}

export interface MuseChatDeleteResponse {
  chatId: string
  trashedPath: string
}

export interface MuseChatSaveArticleResponse {
  articleRelativePath: string
  articleAbsolutePath: string
}

export type MuseChatMessageStatusKind = MuseJobStatus | 'unknown'

export interface MuseChatMessageJobStatus {
  kind: MuseChatMessageStatusKind
  jobId: string
  claimedBy: string | null
  claimedAt: string | null
  message: string | null
  leaseExpired: boolean
  hasImportedReply: boolean
}

const CHAT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,95}$/

const SECRET_ASSIGNMENT_PATTERN =
  /\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|session[_ -]?token|auth[_ -]?token|cookie|password|passwd|client[_ -]?secret)\s*[:=]\s*(?:"[^"\r\n]{6,}"|'[^'\r\n]{6,}'|\S{8,})/i

const SECRET_CONTENT_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:(?:RSA |EC |DSA |ENCRYPTED |OPENSSH )?PRIVATE KEY)-----/,
  /\bBearer\s+(?=[.~+/-]*\w)[A-Za-z0-9._~+/-]{16,}=*/i,
  SECRET_ASSIGNMENT_PATTERN,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[opusr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
]

const utf8Encoder = new TextEncoder()

export function getUtf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length
}

export function validateChatId(raw: string): string | null {
  const value = raw.trim()
  if (value.length < 3 || value.length > 96) {
    return 'ID must be between 3 and 96 characters'
  }
  if (!CHAT_ID_PATTERN.test(value)) {
    return 'ID may only contain letters, digits, hyphen, and underscore'
  }
  return null
}

export function validateChatPrompt(raw: string): string | null {
  if (raw.includes('\u0000')) {
    return 'Message contains invalid NUL character'
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return 'Message cannot be empty'
  }
  if (getUtf8ByteLength(trimmed) > MUSE_CHAT_MAX_PROMPT_BYTES) {
    return 'Message exceeds maximum limit of 64 KiB'
  }
  return null
}

export function validateChatSelection(raw: string): string | null {
  if (!raw) return null
  if (raw.includes('\u0000')) {
    return 'Selection contains invalid NUL character'
  }
  if (getUtf8ByteLength(raw) > MUSE_CHAT_MAX_SELECTION_BYTES) {
    return 'Selection exceeds maximum limit of 32 KiB'
  }
  return null
}

export function buildDeterministicReplyMessageId(jobId: string): string {
  return `reply-${jobId.trim()}`
}

export function canImportChatReplyOnce(
  job: Pick<MuseJobSnapshot, 'id' | 'type' | 'status' | 'hasResult' | 'resultStatus'>,
  existingMessages: readonly Pick<MuseChatMessage, 'messageId' | 'role' | 'jobId'>[]
): boolean {
  if (job.type !== 'chat') return false
  if (validateChatId(job.id) !== null) return false
  if (job.status === 'imported' || job.status === 'failed' || job.resultStatus === 'failed') {
    return false
  }
  const ready = job.status === 'done' || (job.hasResult && job.resultStatus === 'done')
  if (!ready) return false

  const expectedReplyId = buildDeterministicReplyMessageId(job.id)
  const alreadyImported = existingMessages.some(
    (msg) =>
      msg.messageId === expectedReplyId || (msg.role === 'muse' && msg.jobId === job.id)
  )
  return !alreadyImported
}

export function shouldPollMuseChat(
  isRightSidebarOpen: boolean,
  jobs: readonly Pick<MuseJobSnapshot, 'type' | 'status'>[]
): boolean {
  if (!isRightSidebarOpen) return false
  return jobs.some(
    (job) => job.type === 'chat' && job.status !== 'imported' && job.status !== 'failed'
  )
}

export function resolveMessageJobStatus(
  message: Pick<MuseChatMessage, 'role' | 'jobId'>,
  jobs: readonly MuseJobSnapshot[],
  messages: readonly Pick<MuseChatMessage, 'messageId' | 'role' | 'jobId'>[]
): MuseChatMessageJobStatus | null {
  if (message.role !== 'user') return null

  const expectedReplyId = buildDeterministicReplyMessageId(message.jobId)
  const hasImportedReply = messages.some(
    (item) =>
      item.role === 'muse' &&
      (item.messageId === expectedReplyId || item.jobId === message.jobId)
  )

  const linkedJob = jobs.find((job) => job.id === message.jobId)
  if (!linkedJob) {
    return {
      kind: hasImportedReply ? 'imported' : 'unknown',
      jobId: message.jobId,
      claimedBy: null,
      claimedAt: null,
      message: null,
      leaseExpired: false,
      hasImportedReply,
    }
  }

  return {
    kind: linkedJob.status,
    jobId: linkedJob.id,
    claimedBy: linkedJob.claimedBy,
    claimedAt: linkedJob.claimedAt,
    message: linkedJob.message,
    leaseExpired: linkedJob.leaseExpired,
    hasImportedReply,
  }
}

export function hasForbiddenSecretContent(content: string): boolean {
  return SECRET_CONTENT_PATTERNS.some((pattern) => pattern.test(content))
}

function normalizeMessageContext(raw: unknown): MuseChatMessageContextSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const articlePath =
    typeof rec.articlePath === 'string' && rec.articlePath.trim()
      ? rec.articlePath.trim()
      : undefined
  const hasSelection = Boolean(rec.hasSelection)
  if (!articlePath && !hasSelection) return null
  return {
    ...(articlePath ? { articlePath } : {}),
    hasSelection,
  }
}

export function normalizeChatHistory(raw: unknown): MuseChatMessage[] {
  if (!Array.isArray(raw)) return []

  const normalized: MuseChatMessage[] = []
  const seenIds = new Set<string>()

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>

    const messageId = typeof rec.messageId === 'string' ? rec.messageId.trim() : ''
    const jobId = typeof rec.jobId === 'string' ? rec.jobId.trim() : ''
    if (validateChatId(messageId) !== null || validateChatId(jobId) !== null) continue
    if (seenIds.has(messageId)) continue

    const role = rec.role
    if (role !== 'user' && role !== 'muse') continue

    const contentMarkdown = typeof rec.contentMarkdown === 'string' ? rec.contentMarkdown : ''
    if (!contentMarkdown.trim()) continue
    if (hasForbiddenSecretContent(contentMarkdown)) continue

    const seq =
      typeof rec.seq === 'number' && Number.isFinite(rec.seq) && rec.seq >= 0
        ? Math.floor(rec.seq)
        : normalized.length + 1
    const at = typeof rec.at === 'string' ? rec.at.trim() : ''
    const inReplyTo =
      typeof rec.inReplyTo === 'string' && validateChatId(rec.inReplyTo) === null
        ? rec.inReplyTo.trim()
        : undefined
    const accountId =
      typeof rec.accountId === 'string' && rec.accountId.trim()
        ? rec.accountId.trim()
        : undefined
    const context = normalizeMessageContext(rec.context)

    seenIds.add(messageId)
    // Explicitly build allow-listed object so injected secret keys (apiKey, token, cookie, etc.) are stripped.
    normalized.push({
      seq,
      messageId,
      role,
      at,
      jobId,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(accountId ? { accountId } : {}),
      contentMarkdown,
      ...(context ? { context } : {}),
    })
  }

  normalized.sort((a, b) => a.seq - b.seq || a.at.localeCompare(b.at))
  return normalized
}

export function normalizeChatList(raw: unknown): MuseChatMeta[] {
  if (!Array.isArray(raw)) return []

  const normalized: MuseChatMeta[] = []
  const seenIds = new Set<string>()

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (validateChatId(id) !== null || seenIds.has(id)) continue

    const title =
      typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : 'New chat'
    const createdAt = typeof rec.createdAt === 'string' ? rec.createdAt.trim() : ''
    const updatedAt = typeof rec.updatedAt === 'string' ? rec.updatedAt.trim() : createdAt
    const protocolVersion =
      typeof rec.protocolVersion === 'number' && Number.isFinite(rec.protocolVersion)
        ? Math.floor(rec.protocolVersion)
        : 2
    const messageCount =
      typeof rec.messageCount === 'number' && Number.isFinite(rec.messageCount) && rec.messageCount >= 0
        ? Math.floor(rec.messageCount)
        : 0
    const lastJobId =
      typeof rec.lastJobId === 'string' && validateChatId(rec.lastJobId) === null
        ? rec.lastJobId.trim()
        : null
    const archived = Boolean(rec.archived)

    let lastContext: MuseChatLastContext | null = null
    if (rec.lastContext && typeof rec.lastContext === 'object') {
      const ctxRec = rec.lastContext as Record<string, unknown>
      const articlePath =
        typeof ctxRec.articlePath === 'string' && ctxRec.articlePath.trim()
          ? ctxRec.articlePath.trim()
          : undefined
      const workspaceFolder =
        typeof ctxRec.workspaceFolder === 'string' && ctxRec.workspaceFolder.trim()
          ? ctxRec.workspaceFolder.trim()
          : undefined
      if (articlePath || workspaceFolder) {
        lastContext = {
          ...(articlePath ? { articlePath } : {}),
          ...(workspaceFolder ? { workspaceFolder } : {}),
        }
      }
    }

    seenIds.add(id)
    normalized.push({
      id,
      title,
      createdAt,
      updatedAt,
      protocolVersion,
      messageCount,
      lastJobId,
      lastContext,
      archived,
    })
  }

  normalized.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
  return normalized
}

export function extractTitleFromMarkdown(markdown: string, fallback = 'Muse Note'): string {
  for (const line of markdown.split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^#+\s*/, '')
      .replace(/[*_`~]/g, '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) {
      return cleaned.slice(0, 80).trim() || fallback
    }
  }
  return fallback
}

export function buildDeepJobParamsFromText(
  rawText: string,
  fallbackTitle?: string
): { topic: string; notes?: string } {
  const cleanedFull = rawText
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
  const firstHeadingOrLine = extractTitleFromMarkdown(cleanedFull, fallbackTitle || 'Muse Topic')
  const singleLine = cleanedFull.replace(/\s+/g, ' ').trim()

  if (singleLine.length > 0 && singleLine.length <= 200) {
    return { topic: singleLine }
  }

  const topic = firstHeadingOrLine.slice(0, 200).trim() || 'Muse Topic'
  const notes = cleanedFull.length > 4000 ? `${cleanedFull.slice(0, 4000)}...` : cleanedFull
  return {
    topic,
    notes: notes || undefined,
  }
}

export function isLongMuseReply(markdown: string): boolean {
  if (markdown.length > MUSE_CHAT_COLLAPSE_THRESHOLD_CHARS) return true
  return markdown.split('\n').length > 28
}
