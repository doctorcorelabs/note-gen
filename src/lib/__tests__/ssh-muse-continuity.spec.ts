import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canImportJob,
  canReleaseJobClaim,
  canUseFastEndpoint,
  DEFAULT_MUSE_SHARED_FOLDER,
  formatLeaseStatus,
  normalizeMuseRegistry,
  parseMuseResultJson,
  shouldPollSharedJobs,
  toSharedAccountSummary,
  validateAccountSlug,
  validateEndpointInputs,
  validateSharedFolderPath,
  validateTargetFolderPath,
  type MuseJobSnapshot,
} from '../muse-continuity.ts'
import {
  normalizeSshHostsList,
  validateSshHostInput,
} from '../ssh-validation.ts'

function sampleJob(overrides: Partial<MuseJobSnapshot> = {}): MuseJobSnapshot {
  return {
    id: 'job-20261218-093000-ab12cd34',
    createdAt: '2026-12-18T02:30:00Z',
    requestedByAccountId: 'muse-utama',
    type: 'materi',
    title: 'Catatan Uji',
    targetFolder: 'Muse Generate',
    prompt: 'Tulis ringkasan singkat.',
    protocolVersion: 2,
    status: 'queued',
    claimedBy: null,
    claimedAt: null,
    leaseUntil: null,
    heartbeatAt: null,
    leaseExpired: false,
    leaseRemainingSeconds: null,
    canTakeOver: true,
    checkpointSummary: '',
    hasResult: false,
    resultStatus: null,
    message: null,
    importedArticlePath: null,
    jobDir: 'D:\\NoteGenJobs\\shared\\jobs\\job-20261218-093000-ab12cd34',
    history: [],
    ...overrides,
  }
}

test('SSH host validation accepts valid profile and rejects dangerous values', () => {
  const ok = validateSshHostInput({
    name: 'Windows A',
    host: '100.64.0.10',
    port: '2222',
    user: 'muse_user',
    identityFile: 'C:\\Users\\user\\.ssh\\id_ed25519',
    jumpHost: 'bastion@jump.example.com',
  })
  assert.equal(ok.valid, true)
  assert.equal(ok.normalized?.port, 2222)

  assert.equal(
    validateSshHostInput({ name: 'Bad', host: '-oProxyCommand=calc', port: 22, user: 'u' }).valid,
    false
  )
  assert.equal(
    validateSshHostInput({ name: 'Bad', host: '[::1]', port: 22, user: 'u' }).valid,
    false
  )
  assert.equal(
    validateSshHostInput({ name: 'Bad', host: 'server.local', port: 0, user: 'u' }).valid,
    false
  )
  assert.equal(
    validateSshHostInput({ name: 'Bad', host: 'server.local', port: 22, user: '-root' }).valid,
    false
  )
  assert.equal(
    validateSshHostInput({
      name: 'Bad',
      host: 'server.local',
      port: 22,
      user: 'ops',
      jumpHost: '-badjump',
    }).valid,
    false
  )
})

test('SSH host list starts empty without fabricated seed entries', () => {
  assert.deepEqual(normalizeSshHostsList(undefined), [])
  assert.deepEqual(normalizeSshHostsList(null), [])
  assert.deepEqual(normalizeSshHostsList([]), [])
})

test('Muse registry seeds muse-utama and strips deprecated routing fields', () => {
  const seeded = normalizeMuseRegistry(null)
  assert.equal(seeded.sharedFolder, DEFAULT_MUSE_SHARED_FOLDER)
  assert.equal(seeded.activeAccountId, 'muse-utama')
  assert.equal(seeded.accounts.length, 1)
  assert.equal(seeded.accounts[0].id, 'muse-utama')
  assert.equal(seeded.accounts[0].label, 'Muse utama')
  assert.equal(seeded.accounts[0].ready, true)

  const normalized = normalizeMuseRegistry({
    sharedFolder: 'D:\\NoteGenJobs\\shared',
    activeAccountId: 'muse-cadangan',
    accounts: [
      {
        id: 'muse-utama',
        label: 'Muse utama',
        accessNote: 'SSH A',
        ready: true,
        priority: 1,
        enabled: true,
        capabilities: ['materi', 'gambar'],
        jobFolder: 'D:\\NoteGenJobs\\muse-utama',
      },
      {
        id: 'muse-cadangan',
        label: 'Muse cadangan',
        accessNote: 'SSH B',
        ready: false,
        endpoint: {
          baseUrl: 'http://127.0.0.1:20128/v1/',
          model: 'museai/muse-chat',
          keyRef: 'muse-muse-cadangan',
        },
      },
    ],
  })

  assert.equal(normalized.activeAccountId, 'muse-cadangan')
  assert.equal(normalized.accounts.length, 2)
  const firstAsRecord = normalized.accounts[0] as unknown as Record<string, unknown>
  assert.equal('priority' in firstAsRecord, false)
  assert.equal('enabled' in firstAsRecord, false)
  assert.equal('capabilities' in firstAsRecord, false)
  assert.equal('jobFolder' in firstAsRecord, false)
  assert.equal(normalized.accounts[1].endpoint?.baseUrl, 'http://127.0.0.1:20128/v1')

  const sharedSummary = toSharedAccountSummary(normalized.accounts[1]) as unknown as Record<
    string,
    unknown
  >
  assert.equal('keyRef' in sharedSummary, false)
  assert.equal(sharedSummary.hasEndpoint, true)
})

test('Fast endpoint is offered only for non-gambar outputs when configured on active account', () => {
  const withEndpoint = {
    id: 'muse-utama',
    label: 'Muse utama',
    accessNote: '',
    ready: true,
    readinessChecks: { sshAccess: true, sharedFolderAccess: true, localMcpReady: false },
    endpoint: {
      baseUrl: 'http://127.0.0.1:20128/v1',
      model: 'museai/muse-chat',
      keyRef: 'muse-muse-utama',
    },
  }
  const withoutEndpoint = { ...withEndpoint, endpoint: undefined }

  assert.equal(canUseFastEndpoint(withEndpoint, 'materi'), true)
  assert.equal(canUseFastEndpoint(withEndpoint, 'flow'), true)
  assert.equal(canUseFastEndpoint(withEndpoint, 'diagram'), true)
  assert.equal(canUseFastEndpoint(withEndpoint, 'visualisasi'), true)
  assert.equal(canUseFastEndpoint(withEndpoint, 'gambar'), false)
  assert.equal(canUseFastEndpoint(withoutEndpoint, 'materi'), false)
})

test('Job lease, polling, claim release, and import gating rules work accurately', () => {
  const claimedActive = sampleJob({
    status: 'claimed',
    claimedBy: 'muse-utama',
    leaseExpired: false,
    leaseRemainingSeconds: 125,
  })
  assert.equal(formatLeaseStatus(claimedActive).tone, 'active')
  assert.match(formatLeaseStatus(claimedActive).label, /2m 5d/)
  assert.equal(canReleaseJobClaim(claimedActive), true)
  assert.equal(canImportJob(claimedActive), false)

  const claimedExpired = sampleJob({
    status: 'running',
    claimedBy: 'muse-utama',
    leaseExpired: true,
    leaseRemainingSeconds: -30,
  })
  assert.equal(formatLeaseStatus(claimedExpired).tone, 'expired')
  assert.match(formatLeaseStatus(claimedExpired).label, /kedaluwarsa/)

  const doneJob = sampleJob({ status: 'done', hasResult: true, resultStatus: 'done' })
  assert.equal(canImportJob(doneJob), true)
  assert.equal(canReleaseJobClaim(doneJob), false)

  const importedJob = sampleJob({ status: 'imported', hasResult: true, resultStatus: 'done' })
  assert.equal(canImportJob(importedJob), false)

  assert.equal(shouldPollSharedJobs(false, [doneJob]), false)
  assert.equal(shouldPollSharedJobs(true, [doneJob]), true)
  assert.equal(shouldPollSharedJobs(true, [importedJob]), false)
})

test('Result JSON parser validates contract and blocks path traversal', () => {
  const validDone = parseMuseResultJson(
    JSON.stringify({
      id: 'job-1',
      status: 'done',
      finishedAt: '2026-12-18T03:00:00Z',
      articleFile: 'result.md',
      assets: [{ file: 'diagram.png', alt: 'Diagram' }],
      message: 'Selesai',
    })
  )
  assert.equal(validDone.ok, true)
  assert.equal(validDone.result?.assets.length, 1)

  const validFailed = parseMuseResultJson(
    JSON.stringify({
      id: 'job-2',
      status: 'failed',
      message: 'Gagal membuat gambar',
    })
  )
  assert.equal(validFailed.ok, true)
  assert.equal(validFailed.result?.status, 'failed')

  const badTraversal = parseMuseResultJson(
    JSON.stringify({
      id: 'job-3',
      status: 'done',
      assets: [{ file: '../../secret.png' }],
    })
  )
  assert.equal(badTraversal.ok, false)

  const badAbsolute = parseMuseResultJson(
    JSON.stringify({
      id: 'job-4',
      status: 'done',
      assets: [{ file: 'C:\\Windows\\win.ini' }],
    })
  )
  assert.equal(badAbsolute.ok, false)
})

test('Path and account validators reject unsafe inputs', () => {
  assert.equal(validateSharedFolderPath('D:\\NoteGenJobs\\shared'), null)
  assert.notEqual(validateSharedFolderPath('relative\\shared'), null)
  assert.notEqual(validateSharedFolderPath('D:\\NoteGenJobs\\..\\evil'), null)

  assert.equal(validateTargetFolderPath('Muse Generate/Diagram'), null)
  assert.notEqual(validateTargetFolderPath('../outside'), null)
  assert.notEqual(validateTargetFolderPath('C:\\outside'), null)

  assert.equal(validateAccountSlug('muse-2'), null)
  assert.notEqual(validateAccountSlug('Muse 2'), null)
  assert.notEqual(validateAccountSlug('-bad'), null)

  assert.equal(validateEndpointInputs('', ''), null)
  assert.equal(validateEndpointInputs('http://127.0.0.1:20128/v1', 'museai/muse-chat'), null)
  assert.notEqual(validateEndpointInputs('ftp://host/v1', 'm'), null)
  assert.notEqual(validateEndpointInputs('http://127.0.0.1:20128/v1', ''), null)
})
