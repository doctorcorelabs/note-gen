import {
  validateTargetFolderPath,
  type MuseDeepStageStatus,
  type MuseJobSnapshot,
} from './muse-continuity.ts'

export const DEEP_PURPOSES = [
  'koas',
  'ujian',
  'presentasi',
  'riset',
  'umum',
] as const

export type MuseDeepPurpose = (typeof DEEP_PURPOSES)[number]

export const DEEP_PURPOSE_LABELS: Record<MuseDeepPurpose, string> = {
  koas: 'Koas',
  ujian: 'Ujian',
  presentasi: 'Presentasi',
  riset: 'Riset',
  umum: 'Umum',
}

export const DEEP_DEPTHS = ['cepat', 'standar', 'deep'] as const

export type MuseDeepDepth = (typeof DEEP_DEPTHS)[number]

export const DEEP_DEPTH_LABELS: Record<MuseDeepDepth, string> = {
  cepat: 'Cepat',
  standar: 'Standar',
  deep: 'Deep',
}

export const DEEP_LANGUAGES = [
  { id: 'id', label: 'Bahasa Indonesia' },
  { id: 'en', label: 'English' },
] as const

export const CANONICAL_DEEP_STAGES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'intake', label: 'Intake & Scope' },
  { id: 'deep-search', label: 'Deep Search' },
  { id: 'screening', label: 'Screening' },
  { id: 'deep-research', label: 'Deep Research' },
  { id: 'deep-analysis', label: 'Deep Analysis' },
  { id: 'writing', label: 'Penulisan Materi' },
  { id: 'visualization', label: 'Visualisasi' },
  { id: 'figure', label: 'Figure & Gambar' },
  { id: 'summary-mini-notes', label: 'Summary & Mini Notes' },
  { id: 'qa', label: 'QA & Verifikasi' },
  { id: 'import-ready', label: 'Siap Impor' },
]

export interface MuseImportedCanvasItem {
  file: string
  role: string
  title: string
  canvasType: string
  document: Record<string, unknown>
}

export interface MusePackageImportResponse {
  jobId: string
  packageTitle: string
  packageRelativeDir: string
  packageAbsoluteDir: string
  mainArticleRelativePath: string
  mainArticleAbsolutePath: string
  importedFiles: string[]
  copiedAssets: string[]
  canvasItems: MuseImportedCanvasItem[]
  warnings: string[]
}

export const CONNECTOR_CATEGORIES = [
  'deep-search',
  'literature',
  'extraction',
  'figure',
  'reference',
  'custom',
] as const

export type MuseConnectorCategory = (typeof CONNECTOR_CATEGORIES)[number]

export const CONNECTOR_CATEGORY_LABELS: Record<MuseConnectorCategory, string> = {
  'deep-search': 'Deep Search',
  literature: 'Literatur',
  extraction: 'Ekstraksi',
  figure: 'Figure',
  reference: 'Referensi',
  custom: 'Custom',
}

export type MuseConnectorAuthMode = 'none' | 'bearer' | 'x-api-key'

export interface MuseConnectorTestResult {
  ok: boolean
  status: number
  message: string
  testedAt: string
}

export interface MuseConnectorEntry {
  id: string
  preset: string
  label: string
  category: MuseConnectorCategory
  baseUrl: string
  keyRef: string
  requiresKey: boolean
  isPreset: boolean
  authMode?: MuseConnectorAuthMode
  testPath?: string
  hint?: string
  lastTest?: MuseConnectorTestResult
}

export interface MuseConnectorRegistryState {
  version: 1
  connectors: MuseConnectorEntry[]
}

export interface DeepStageProgressSummary {
  doneCount: number
  totalCount: number
  percent: number
  currentStageId: string | null
  currentStageLabel: string | null
  failedStageId: string | null
}

export interface DeepJobFormInput {
  topic: string
  purpose: string
  depth: string
  language?: string
  targetFolder: string
  notes?: string
}

export interface DeepJobFormValidationResult {
  valid: boolean
  error?: string
  normalized?: {
    topic: string
    purpose: MuseDeepPurpose
    depth: MuseDeepDepth
    language: string
    targetFolder: string
    notes?: string
  }
}

export interface ConnectorInputValidation {
  id?: string
  label: string
  category: string
  baseUrl: string
  authMode?: string
  testPath?: string
}

const CONNECTOR_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function buildKeyRefForConnector(connectorId: string): string {
  const safeSlug = connectorId.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-')
  return `muse-conn-${safeSlug || 'custom'}`
}

export function slugifyConnectorId(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || 'custom-connector'
}

export const PRESET_CONNECTOR_SEEDS: ReadonlyArray<Omit<MuseConnectorEntry, 'lastTest'>> = [
  {
    id: 'exa',
    preset: 'exa',
    label: 'Exa',
    category: 'deep-search',
    baseUrl: 'https://api.exa.ai',
    keyRef: buildKeyRefForConnector('exa'),
    requiresKey: true,
    isPreset: true,
    hint: 'Pencarian web semantik dan pengambilan isi halaman.',
  },
  {
    id: 'pubmed',
    preset: 'pubmed',
    label: 'PubMed NCBI',
    category: 'literature',
    baseUrl: 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils',
    keyRef: buildKeyRefForConnector('pubmed'),
    requiresKey: false,
    isPreset: true,
    hint: 'Literatur biomedis NCBI E-utilities; publik tanpa key (key opsional untuk rate limit lebih tinggi).',
  },
  {
    id: 'europe-pmc',
    preset: 'europe-pmc',
    label: 'Europe PMC',
    category: 'literature',
    baseUrl: 'https://www.ebi.ac.uk/europepmc/webservices/rest',
    keyRef: buildKeyRefForConnector('europe-pmc'),
    requiresKey: false,
    isPreset: true,
    hint: 'Abstrak dan fulltext open access biomedis; publik tanpa key.',
  },
  {
    id: 'openalex',
    preset: 'openalex',
    label: 'OpenAlex',
    category: 'literature',
    baseUrl: 'https://api.openalex.org',
    keyRef: buildKeyRefForConnector('openalex'),
    requiresKey: false,
    isPreset: true,
    hint: 'Metadata artikel ilmiah dan graf sitasi; publik tanpa key (key opsional).',
  },
  {
    id: 'crossref',
    preset: 'crossref',
    label: 'Crossref',
    category: 'literature',
    baseUrl: 'https://api.crossref.org',
    keyRef: buildKeyRefForConnector('crossref'),
    requiresKey: false,
    isPreset: true,
    hint: 'Resolusi DOI dan metadata publikasi; publik tanpa key.',
  },
  {
    id: 'semantic-scholar',
    preset: 'semantic-scholar',
    label: 'Semantic Scholar',
    category: 'literature',
    baseUrl: 'https://api.semanticscholar.org/graph/v1',
    keyRef: buildKeyRefForConnector('semantic-scholar'),
    requiresKey: false,
    isPreset: true,
    hint: 'Graf sitasi dan ringkasan paper; publik dengan key opsional.',
  },
  {
    id: 'scopus',
    preset: 'scopus',
    label: 'Scopus',
    category: 'literature',
    baseUrl: 'https://api.elsevier.com/content/search/scopus',
    keyRef: buildKeyRefForConnector('scopus'),
    requiresKey: true,
    isPreset: true,
    hint: 'Pencarian dan abstrak Elsevier Scopus (butuh API key Elsevier).',
  },
  {
    id: 'embase',
    preset: 'embase',
    label: 'Embase',
    category: 'literature',
    baseUrl: 'https://api.elsevier.com/content/search/embase',
    keyRef: buildKeyRefForConnector('embase'),
    requiresKey: true,
    isPreset: true,
    hint: 'Basis data biomedis Elsevier Embase (butuh API key dan entitlement).',
  },
  {
    id: 'sciencedirect',
    preset: 'sciencedirect',
    label: 'ScienceDirect',
    category: 'literature',
    baseUrl: 'https://api.elsevier.com/content/search/sciencedirect',
    keyRef: buildKeyRefForConnector('sciencedirect'),
    requiresKey: true,
    isPreset: true,
    hint: 'Pencarian artikel Elsevier ScienceDirect (butuh API key Elsevier).',
  },
  {
    id: 'web-of-science',
    preset: 'web-of-science',
    label: 'Web of Science',
    category: 'literature',
    baseUrl: 'https://api.clarivate.com/apis/wos-starter/v1',
    keyRef: buildKeyRefForConnector('web-of-science'),
    requiresKey: true,
    isPreset: true,
    hint: 'Indeks sitasi Clarivate Web of Science Starter API.',
  },
  {
    id: 'unpaywall',
    preset: 'unpaywall',
    label: 'Unpaywall',
    category: 'literature',
    baseUrl: 'https://api.unpaywall.org/v2',
    keyRef: buildKeyRefForConnector('unpaywall'),
    requiresKey: false,
    isPreset: true,
    hint: 'Pencarian tautan open access legal dari DOI; publik tanpa key (opsional isi email kontak).',
  },
  {
    id: 'ocr-space',
    preset: 'ocr-space',
    label: 'OCR.space',
    category: 'extraction',
    baseUrl: 'https://api.ocr.space/parse',
    keyRef: buildKeyRefForConnector('ocr-space'),
    requiresKey: true,
    isPreset: true,
    hint: 'Ekstraksi teks OCR untuk PDF dan gambar.',
  },
  {
    id: 'mistral-ocr',
    preset: 'mistral-ocr',
    label: 'Mistral OCR',
    category: 'extraction',
    baseUrl: 'https://api.mistral.ai/v1',
    keyRef: buildKeyRefForConnector('mistral-ocr'),
    requiresKey: true,
    isPreset: true,
    hint: 'Layanan OCR dokumen berbasis API Mistral.',
  },
  {
    id: 'openverse',
    preset: 'openverse',
    label: 'Openverse',
    category: 'figure',
    baseUrl: 'https://api.openverse.org/v1',
    keyRef: buildKeyRefForConnector('openverse'),
    requiresKey: false,
    isPreset: true,
    hint: 'Gambar nyata berlisensi terbuka untuk figure; publik tanpa key.',
  },
  {
    id: 'zotero',
    preset: 'zotero',
    label: 'Zotero',
    category: 'reference',
    baseUrl: 'https://api.zotero.org',
    keyRef: buildKeyRefForConnector('zotero'),
    requiresKey: true,
    isPreset: true,
    hint: 'Sinkronisasi dan pencarian koleksi referensi Zotero user.',
  },
]

export function createDefaultConnectorRegistry(): MuseConnectorRegistryState {
  return {
    version: 1,
    connectors: PRESET_CONNECTOR_SEEDS.map((preset) => ({ ...preset })),
  }
}

export function validateHttpBaseUrl(raw: string): string | null {
  const clean = raw.trim().replace(/\/+$/, '')
  if (!clean) return 'Base URL wajib diisi'
  if (/[\u0000-\u001f\u007f]/.test(clean)) {
    return 'Base URL mengandung karakter kontrol tidak valid'
  }
  try {
    const parsed = new URL(clean)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'Base URL harus memakai skema http:// atau https://'
    }
    if (!parsed.hostname) {
      return 'Base URL harus menyertakan host'
    }
  } catch {
    return 'Format Base URL tidak valid'
  }
  return null
}

function isConnectorCategory(value: string): value is MuseConnectorCategory {
  return (CONNECTOR_CATEGORIES as readonly string[]).includes(value)
}

function normalizeAuthMode(raw: unknown): MuseConnectorAuthMode | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'none' || lower === 'bearer' || lower === 'x-api-key') {
    return lower
  }
  return undefined
}

function normalizeTestPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim()
  if (!clean) return undefined
  if (/[\u0000-\u001f\u007f]/.test(clean)) return undefined
  if (clean.includes('://') || clean.startsWith('//') || clean.includes('@')) {
    return undefined
  }
  return clean.startsWith('/') || clean.startsWith('?') ? clean : `/${clean}`
}

function normalizeLastTest(raw: unknown): MuseConnectorTestResult | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.ok !== 'boolean') return undefined
  const status = typeof obj.status === 'number' && Number.isFinite(obj.status) ? obj.status : 0
  const message = typeof obj.message === 'string' ? obj.message.trim().slice(0, 300) : ''
  const testedAt = typeof obj.testedAt === 'string' ? obj.testedAt.trim() : ''
  if (!message && !testedAt) return undefined
  return { ok: obj.ok, status, message, testedAt }
}

/**
 * Normalizes connector registry loaded from muse-connectors.json.
 * Guarantees all 15 built-in presets exist without seeded secrets or fabricated hosts,
 * and strips any secret-like fields if present in raw input.
 */
export function normalizeConnectorRegistry(raw: unknown): MuseConnectorRegistryState {
  const presetMap = new Map<string, Omit<MuseConnectorEntry, 'lastTest'>>()
  for (const preset of PRESET_CONNECTOR_SEEDS) {
    presetMap.set(preset.id, preset)
  }

  const storedById = new Map<string, Record<string, unknown>>()
  const customEntries: MuseConnectorEntry[] = []
  const seenCustom = new Set<string>()

  const rawConnectors =
    raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).connectors)
      ? ((raw as Record<string, unknown>).connectors as unknown[])
      : Array.isArray(raw)
        ? raw
        : []

  for (const item of rawConnectors) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : ''
    if (!id || !CONNECTOR_SLUG_PATTERN.test(id)) continue

    if (presetMap.has(id)) {
      storedById.set(id, obj)
      continue
    }

    if (seenCustom.has(id)) continue
    const label = typeof obj.label === 'string' ? obj.label.trim() : ''
    const baseUrlRaw = typeof obj.baseUrl === 'string' ? obj.baseUrl.trim().replace(/\/+$/, '') : ''
    if (!label || validateHttpBaseUrl(baseUrlRaw) !== null) continue

    const rawCat = typeof obj.category === 'string' ? obj.category.trim().toLowerCase() : 'custom'
    const category: MuseConnectorCategory = isConnectorCategory(rawCat) ? rawCat : 'custom'
    const rawKeyRef = typeof obj.keyRef === 'string' ? obj.keyRef.trim() : ''
    const safeKeyRef =
      rawKeyRef && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(rawKeyRef)
        ? rawKeyRef
        : buildKeyRefForConnector(id)

    seenCustom.add(id)
    // Explicitly construct clean object without any secret/apiKey/token/password fields.
    customEntries.push({
      id,
      preset: 'custom',
      label,
      category,
      baseUrl: baseUrlRaw,
      keyRef: safeKeyRef,
      requiresKey: Boolean(obj.requiresKey),
      isPreset: false,
      authMode: normalizeAuthMode(obj.authMode) ?? 'bearer',
      testPath: normalizeTestPath(obj.testPath),
      hint: typeof obj.hint === 'string' && obj.hint.trim() ? obj.hint.trim() : undefined,
      lastTest: normalizeLastTest(obj.lastTest),
    })
  }

  const normalizedPresets: MuseConnectorEntry[] = PRESET_CONNECTOR_SEEDS.map((seed) => {
    const stored = storedById.get(seed.id)
    if (!stored) {
      return { ...seed }
    }
    const storedBaseUrl =
      typeof stored.baseUrl === 'string' ? stored.baseUrl.trim().replace(/\/+$/, '') : ''
    const baseUrl =
      storedBaseUrl && validateHttpBaseUrl(storedBaseUrl) === null ? storedBaseUrl : seed.baseUrl
    return {
      ...seed,
      baseUrl,
      lastTest: normalizeLastTest(stored.lastTest),
    }
  })

  return {
    version: 1,
    connectors: [...normalizedPresets, ...customEntries],
  }
}

export function validateConnectorInput(input: ConnectorInputValidation): {
  valid: boolean
  error?: string
} {
  const label = input.label.trim()
  if (!label) {
    return { valid: false, error: 'Nama konektor wajib diisi' }
  }
  if (label.length > 64) {
    return { valid: false, error: 'Nama konektor maksimal 64 karakter' }
  }
  if (input.id !== undefined) {
    const cleanId = input.id.trim().toLowerCase()
    if (!cleanId || !CONNECTOR_SLUG_PATTERN.test(cleanId)) {
      return {
        valid: false,
        error: 'ID konektor hanya boleh huruf kecil, angka, hyphen, dan underscore',
      }
    }
  }
  if (!isConnectorCategory(input.category.trim().toLowerCase())) {
    return { valid: false, error: 'Kategori konektor tidak valid' }
  }
  const urlErr = validateHttpBaseUrl(input.baseUrl)
  if (urlErr) {
    return { valid: false, error: urlErr }
  }
  if (input.testPath && input.testPath.trim()) {
    const pathVal = input.testPath.trim()
    if (
      /[\u0000-\u001f\u007f]/.test(pathVal) ||
      pathVal.includes('://') ||
      pathVal.startsWith('//') ||
      pathVal.includes('@')
    ) {
      return {
        valid: false,
        error: 'Test path harus berupa path relatif (contoh: /health atau /models)',
      }
    }
  }
  if (input.authMode && !normalizeAuthMode(input.authMode)) {
    return { valid: false, error: 'Mode autentikasi tidak valid' }
  }
  return { valid: true }
}

export function computeDeepStageProgress(
  stages: MuseDeepStageStatus[] | undefined
): DeepStageProgressSummary {
  if (!stages || stages.length === 0) {
    return {
      doneCount: 0,
      totalCount: 0,
      percent: 0,
      currentStageId: null,
      currentStageLabel: null,
      failedStageId: null,
    }
  }

  const totalCount = stages.length
  const doneCount = stages.filter((stage) => stage.status.toLowerCase() === 'done').length
  const percent = Math.min(100, Math.round((doneCount * 100) / totalCount))

  const running = stages.find((stage) => stage.status.toLowerCase() === 'running')
  const failed = stages.find((stage) => stage.status.toLowerCase() === 'failed')
  const pending = stages.find((stage) => stage.status.toLowerCase() === 'pending')

  const current = running ?? failed ?? pending ?? null

  return {
    doneCount,
    totalCount,
    percent,
    currentStageId: current?.id ?? null,
    currentStageLabel: current?.label ?? null,
    failedStageId: failed?.id ?? null,
  }
}

export function validateDeepJobForm(input: DeepJobFormInput): DeepJobFormValidationResult {
  const topic = input.topic.trim()
  if (!topic) {
    return { valid: false, error: 'Topik Deep Generate wajib diisi' }
  }
  if (topic.length > 200) {
    return { valid: false, error: 'Topik Deep Generate maksimal 200 karakter' }
  }
  if (/[\u0000-\u001f\u007f]/.test(topic)) {
    return { valid: false, error: 'Topik mengandung karakter kontrol tidak valid' }
  }

  const purposeRaw = input.purpose.trim().toLowerCase()
  if (!(DEEP_PURPOSES as readonly string[]).includes(purposeRaw)) {
    return {
      valid: false,
      error: 'Tujuan tidak valid (pilih: koas, ujian, presentasi, riset, atau umum)',
    }
  }

  const depthRaw = input.depth.trim().toLowerCase()
  if (!(DEEP_DEPTHS as readonly string[]).includes(depthRaw)) {
    return {
      valid: false,
      error: 'Kedalaman tidak valid (pilih: cepat, standar, atau deep)',
    }
  }

  const language = (input.language ?? 'id').trim() || 'id'
  if (language.length > 32 || /[\u0000-\u001f\u007f]/.test(language)) {
    return { valid: false, error: 'Bahasa tidak valid' }
  }

  const folderErr = validateTargetFolderPath(input.targetFolder)
  if (folderErr) {
    return { valid: false, error: folderErr }
  }

  const notes = input.notes?.trim() || undefined

  return {
    valid: true,
    normalized: {
      topic,
      purpose: purposeRaw as MuseDeepPurpose,
      depth: depthRaw as MuseDeepDepth,
      language,
      targetFolder: input.targetFolder.trim(),
      notes,
    },
  }
}

export function isDeepPackageJob(
  job: Pick<MuseJobSnapshot, 'type' | 'hasPackageManifest'>
): boolean {
  return job.type === 'deep' || Boolean(job.hasPackageManifest)
}
