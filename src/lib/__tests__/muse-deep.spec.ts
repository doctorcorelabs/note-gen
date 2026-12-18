import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildKeyRefForConnector,
  CANONICAL_DEEP_STAGES,
  computeDeepStageProgress,
  createDefaultConnectorRegistry,
  DEEP_DEPTHS,
  DEEP_PURPOSES,
  isDeepPackageJob,
  normalizeConnectorRegistry,
  PRESET_CONNECTOR_SEEDS,
  validateConnectorInput,
  validateDeepJobForm,
} from '../muse-deep.ts'
import type { MuseDeepStageStatus } from '../muse-continuity.ts'

test('Connector registry seeds all 15 built-in presets with zero custom hosts and zero secrets', () => {
  const registry = createDefaultConnectorRegistry()
  assert.equal(registry.version, 1)
  assert.equal(registry.connectors.length, 15)

  const expectedIds = [
    'exa',
    'pubmed',
    'europe-pmc',
    'openalex',
    'crossref',
    'semantic-scholar',
    'scopus',
    'embase',
    'sciencedirect',
    'web-of-science',
    'unpaywall',
    'ocr-space',
    'mistral-ocr',
    'openverse',
    'zotero',
  ]
  assert.deepEqual(
    registry.connectors.map((c) => c.id),
    expectedIds
  )

  for (const connector of registry.connectors) {
    assert.equal(connector.isPreset, true)
    assert.equal(connector.keyRef, buildKeyRefForConnector(connector.id))
    assert.match(connector.baseUrl, /^https:\/\//)
    const raw = connector as unknown as Record<string, unknown>
    assert.equal('apiKey' in raw, false)
    assert.equal('secret' in raw, false)
    assert.equal('token' in raw, false)
    assert.equal('password' in raw, false)
  }
})

test('Connector registry normalization strips injected secret fields and invalid entries', () => {
  const normalized = normalizeConnectorRegistry({
    version: 1,
    connectors: [
      {
        id: 'exa',
        preset: 'exa',
        label: 'Exa',
        category: 'deep-search',
        baseUrl: 'https://api.exa.ai/',
        keyRef: 'muse-conn-exa',
        apiKey: 'sk-must-be-stripped',
        secret: 'top-secret',
        token: 'tok-123',
        password: 'pw',
        lastTest: {
          ok: true,
          status: 200,
          message: 'Terhubung (HTTP 200).',
          testedAt: '2026-12-18T04:00:00Z',
        },
      },
      {
        id: 'pubmed',
        baseUrl: 'file:///etc/passwd',
      },
      {
        id: 'campus-proxy',
        preset: 'custom',
        label: 'Campus Proxy',
        category: 'literature',
        baseUrl: 'https://proxy.university.example/api/',
        authMode: 'x-api-key',
        testPath: 'health',
        apiKey: 'secret-should-not-persist',
        secret: 'also-stripped',
      },
      {
        id: 'bad-custom-scheme',
        label: 'Bad',
        category: 'custom',
        baseUrl: 'ftp://invalid.example',
      },
      {
        id: '-invalid-id',
        label: 'Bad ID',
        category: 'custom',
        baseUrl: 'https://valid.example',
      },
    ],
  })

  // All 15 presets + 1 valid custom connector = 16
  assert.equal(normalized.connectors.length, PRESET_CONNECTOR_SEEDS.length + 1)

  const exa = normalized.connectors.find((c) => c.id === 'exa')
  assert.ok(exa)
  assert.equal(exa.baseUrl, 'https://api.exa.ai')
  assert.equal(exa.lastTest?.ok, true)
  const exaRec = exa as unknown as Record<string, unknown>
  assert.equal('apiKey' in exaRec, false)
  assert.equal('secret' in exaRec, false)
  assert.equal('token' in exaRec, false)
  assert.equal('password' in exaRec, false)

  // Invalid file:// override on pubmed falls back to official preset baseUrl.
  const pubmed = normalized.connectors.find((c) => c.id === 'pubmed')
  assert.equal(pubmed?.baseUrl, 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils')

  // Valid custom connector preserved, normalized, and stripped of secrets.
  const custom = normalized.connectors.find((c) => c.id === 'campus-proxy')
  assert.ok(custom)
  assert.equal(custom.isPreset, false)
  assert.equal(custom.baseUrl, 'https://proxy.university.example/api')
  assert.equal(custom.authMode, 'x-api-key')
  assert.equal(custom.testPath, '/health')
  assert.equal(custom.keyRef, 'muse-conn-campus-proxy')
  const customRec = custom as unknown as Record<string, unknown>
  assert.equal('apiKey' in customRec, false)
  assert.equal('secret' in customRec, false)
})

test('Connector input validator blocks unsafe URLs and test paths', () => {
  assert.equal(
    validateConnectorInput({
      label: 'My Literature API',
      category: 'literature',
      baseUrl: 'https://api.example.org/v1',
      authMode: 'bearer',
      testPath: '/status',
    }).valid,
    true
  )
  assert.equal(
    validateConnectorInput({
      label: '',
      category: 'custom',
      baseUrl: 'https://api.example.org',
    }).valid,
    false
  )
  assert.equal(
    validateConnectorInput({
      label: 'Bad URL',
      category: 'custom',
      baseUrl: 'javascript:alert(1)',
    }).valid,
    false
  )
  assert.equal(
    validateConnectorInput({
      label: 'Bad Test Path',
      category: 'custom',
      baseUrl: 'https://api.example.org',
      testPath: 'https://attacker.example/steal',
    }).valid,
    false
  )
})

test('Deep stage progress computes percentage, active stage, and failed stage accurately', () => {
  assert.deepEqual(computeDeepStageProgress(undefined), {
    doneCount: 0,
    totalCount: 0,
    percent: 0,
    currentStageId: null,
    currentStageLabel: null,
    failedStageId: null,
  })

  const makeStages = (statuses: string[]): MuseDeepStageStatus[] =>
    CANONICAL_DEEP_STAGES.map((stage, index) => ({
      id: stage.id,
      label: stage.label,
      status: statuses[index] ?? 'pending',
    }))

  // Initial: 0/11 done
  const initial = computeDeepStageProgress(makeStages([]))
  assert.equal(initial.doneCount, 0)
  assert.equal(initial.totalCount, 11)
  assert.equal(initial.percent, 0)
  assert.equal(initial.currentStageId, 'intake')

  // Mid-run: 3 done + 1 running -> round(300/11) = 27%
  const mid = computeDeepStageProgress(
    makeStages(['done', 'done', 'done', 'running'])
  )
  assert.equal(mid.doneCount, 3)
  assert.equal(mid.percent, 27)
  assert.equal(mid.currentStageId, 'deep-research')
  assert.equal(mid.currentStageLabel, 'Deep Research')
  assert.equal(mid.failedStageId, null)

  // Failed stage
  const failed = computeDeepStageProgress(
    makeStages(['done', 'done', 'failed'])
  )
  assert.equal(failed.doneCount, 2)
  assert.equal(failed.percent, 18)
  assert.equal(failed.currentStageId, 'screening')
  assert.equal(failed.failedStageId, 'screening')

  // All 11 done -> 100%
  const allDone = computeDeepStageProgress(
    makeStages(Array(11).fill('done'))
  )
  assert.equal(allDone.doneCount, 11)
  assert.equal(allDone.percent, 100)
  assert.equal(allDone.currentStageId, null)
})

test('Deep job form validation accepts valid inputs and rejects unsafe values', () => {
  for (const purpose of DEEP_PURPOSES) {
    for (const depth of DEEP_DEPTHS) {
      const ok = validateDeepJobForm({
        topic: 'Sepsis dan Syok Septik',
        purpose,
        depth,
        language: 'id',
        targetFolder: 'Kedokteran/Interna',
      })
      assert.equal(ok.valid, true)
      assert.equal(ok.normalized?.purpose, purpose)
      assert.equal(ok.normalized?.depth, depth)
    }
  }

  assert.equal(
    validateDeepJobForm({
      topic: '   ',
      purpose: 'koas',
      depth: 'deep',
      targetFolder: 'Muse Generate',
    }).valid,
    false
  )

  assert.equal(
    validateDeepJobForm({
      topic: 'A'.repeat(201),
      purpose: 'koas',
      depth: 'deep',
      targetFolder: 'Muse Generate',
    }).valid,
    false
  )

  assert.equal(
    validateDeepJobForm({
      topic: 'Valid Topic',
      purpose: 'unknown',
      depth: 'deep',
      targetFolder: 'Muse Generate',
    }).valid,
    false
  )

  assert.equal(
    validateDeepJobForm({
      topic: 'Valid Topic',
      purpose: 'koas',
      depth: 'extreme',
      targetFolder: 'Muse Generate',
    }).valid,
    false
  )

  assert.equal(
    validateDeepJobForm({
      topic: 'Valid Topic',
      purpose: 'koas',
      depth: 'deep',
      targetFolder: '../escape',
    }).valid,
    false
  )

  assert.equal(
    validateDeepJobForm({
      topic: 'Valid Topic',
      purpose: 'koas',
      depth: 'deep',
      targetFolder: 'D:\\outside',
    }).valid,
    false
  )
})

test('Deep package detection distinguishes deep jobs from legacy single-file jobs', () => {
  assert.equal(isDeepPackageJob({ type: 'deep', hasPackageManifest: false }), true)
  assert.equal(isDeepPackageJob({ type: 'materi', hasPackageManifest: true }), true)
  assert.equal(isDeepPackageJob({ type: 'materi', hasPackageManifest: false }), false)
})
