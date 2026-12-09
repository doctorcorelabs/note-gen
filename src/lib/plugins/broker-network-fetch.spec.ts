// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the broker network fetch (E4, desain E4 seksi
// 3.1-3.4 and seksi 11.3 E4-29 to E4-35, E4-37): pluginId +
// workspaceId in the invoke arguments, the pre/post-fetch
// permission gates, the local concurrency guard, the forbidden
// headers, the response-shape validation, and the error mapping
// table, including the E4-OPEN-1 proof that the mapping depends
// on the adapter delivering the handler error unmodified.
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// The platform invoke, workspace path, plugin store, article
// store, and setting store are mocked; no test sends real HTTP.
// The build phase is mocked to 'p3' with the kill-switch
// override cleared so the G3 seam lets the calls through and
// the phase gate allows network.fetch. Five network plugins
// (net-1 to net-5) share one origin grant so the global
// concurrency limit can be reached.
//
// What is pinned here:
// - E4-29: the invoke arguments carry the caller's pluginId and
//   the opaque workspaceId, with url, method, headers, body,
//   timeoutMs.
// - E4-30: the pre-fetch gate (broker.ts:1019) rejects without a
//   grant and the invoke is never called.
// - E4-31: the post-fetch re-check (broker.ts:1076) discards the
//   response when the grant is revoked mid-fetch.
// - E4-32: the local guard answers the 5th request per plugin
//   and the 17th request globally with QuotaExceeded without an
//   invoke, and the counters return to 0 after completion.
// - E4-33: authorization, proxy-authorization, and x-csrf-token
//   are forbidden headers; ordinary headers still pass.
// - E4-34: a malformed proxy response is answered RuntimeFailure
//   (the handler validates the shape); a well-formed response is
//   returned intact.
// - E4-35 (E4-OPEN-1): every envelope code maps to the
//   PluginError of the desain E4 seksi 3.4 table, through the
//   REAL web adapter and the REAL handler with a stub fetch, so
//   the test proves the code reaches fetchNetwork unmodified;
//   the negative control shows the same envelope collapsing to
//   a generic RuntimeFailure when the adapter replaces the
//   handler error with backend_error (the old adapter behavior).
// - E4-37 (allow side): invokePluginCapability lets
//   network.fetch through at effective phase p3 and returns the
//   proxy response; ai.generate/ai.cancel pass the gate (they
//   fail later on their own validation, not on the phase).

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __setTauriInternalsForTests } from '@/lib/platform/detect'
import { capabilityError } from '@/lib/platform/errors'
import { isPluginError } from '@notegen/plugin-api'

import {
  __resetPluginKillSwitchOverrideForTests,
  setPluginKillSwitchOverride,
} from './plugin-kill-switch'

const ORIGIN = 'https://api.example.com'
const RESPONSE = {
  url: `${ORIGIN}/v1/notes`,
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: '{"notes":[]}',
}

function fingerprint(pluginId: string): string {
  return JSON.stringify([
    1,
    pluginId,
    '1.0.0',
    'sha256:net',
    'marketplace',
    '@unknown-marketplace-source',
  ])
}

function makeNetPlugin(pluginId: string): Record<string, unknown> {
  return {
    manifest: {
      id: pluginId,
      name: 'Net',
      version: '1.0.0',
      apiVersion: '1',
      minAppVersion: '0.1.0',
      platforms: ['desktop'],
      permissions: {
        'network.fetch': { scope: 'network-origins', optional: false },
      },
      contributes: {},
    },
    source: 'marketplace',
    activeVersion: '1.0.0',
    pendingActivation: false,
    installedAt: '2026-09-01T00:00:00.000Z',
    contentHash: 'sha256:net',
    verified: false,
  }
}

function makeWorkspaceState(pluginId: string, granted: boolean): Record<string, unknown> {
  return {
    enablement: 'workspace',
    enabledFingerprint: fingerprint(pluginId),
    permissions: {
      'network.fetch': {
        permission: 'network.fetch',
        granted,
        paths: [ORIGIN],
        manifestFingerprint: fingerprint(pluginId),
      },
    },
    settings: {},
  }
}

const PLUGIN_IDS = ['net-1', 'net-2', 'net-3', 'net-4', 'net-5']
const PLUGINS = PLUGIN_IDS.map((id) => makeNetPlugin(id))

// Mutable per-plugin workspace state, rebuilt fresh in
// beforeEach. The authoritative read and the store read point at
// SEPARATE objects so a test can revoke one side only: the
// pre-fetch gate (E4-30) reads the store side, while the context
// guard reads the authoritative side.
const networkMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  authoritativeStates: {} as Record<string, Record<string, unknown>>,
}))

const mockInvoke = networkMocks.invoke

const PLUGIN_STORE_STATE = {
  currentWorkspaceId: 'ws-test',
  currentWorkspaceKey: '@notegen-default-workspace',
  installed: PLUGINS,
  workspaceStates: {} as Record<string, Record<string, Record<string, unknown>>>,
  isEnabled: () => true,
  addLog: () => undefined,
  getSetting: () => undefined,
}

const ARTICLE_STATE = {
  activeFilePath: '',
  aiGeneratingFilePath: '',
  openTabs: [],
  reconcileLocalFile: () => true,
  loadCollapsibleFiles: async () => undefined,
  loadFileTree: async () => undefined,
  ensurePathExpanded: async () => undefined,
  scheduleVectorCalculation: () => undefined,
  cleanTabsByDeletedFile: async () => undefined,
  removeLocalEntry: () => undefined,
  setActiveFilePath: async () => undefined,
  setActiveTabId: () => undefined,
  removeTab: async () => undefined,
  moveLocalEntry: () => undefined,
  syncOpenTabsForPathChange: async () => undefined,
}

vi.mock('@/lib/platform', async () => {
  const detect = await import('@/lib/platform/detect')
  return {
    platform: {
      invoke: {
        invoke: (...args: unknown[]) => networkMocks.invoke(...args),
      },
      path: {
        join: (...parts: string[]) => parts.join('/'),
        appDataDir: async () => '/appdata',
      },
      os: {
        platform: () => 'web',
        getAppVersion: async () => '0.39.2',
      },
      event: { emit: async () => undefined },
    },
    isTauri: () => detect.isTauri(),
  }
})

vi.mock('@/lib/workspace', () => ({
  getWorkspacePath: async () => ({ path: 'article', isCustom: false }),
}))

vi.mock('@/stores/plugins', () => ({
  readAuthoritativePluginWorkspaceState: async (pluginId: string) =>
    networkMocks.authoritativeStates[pluginId],
  usePluginStore: {
    getState: () => PLUGIN_STORE_STATE,
    setState: () => undefined,
    subscribe: () => () => undefined,
  },
}))

vi.mock('@/stores/setting', () => ({
  default: { getState: () => ({ developerMode: true, workspacePath: '' }) },
}))

vi.mock('@/stores/article', () => ({
  default: { getState: () => ARTICLE_STATE },
}))

vi.mock('@/db/activity', () => ({
  recordWritingActivity: async () => undefined,
}))

vi.mock('@/lib/plugins/plugin-web-phase', () => ({
  PLUGIN_WEB_PHASE: 'p3',
}))

import { createPluginContext, invokePluginCapability } from './broker'
import { createHandlerRegistry } from '@/lib/platform/invoke/handlers'
import { createWebInvokeAdapter } from '@/lib/platform/invoke/web'
import { createPluginNetworkFetchHandler } from '@/lib/platform/invoke/plugin-network-fetch-handler'

function makeContext(pluginId: string): ReturnType<typeof createPluginContext> {
  const plugin = PLUGINS.find((entry) => (entry['manifest'] as { id: string }).id === pluginId)
  if (!plugin) throw new Error(`no fixture plugin ${pluginId}`)
  return createPluginContext({
    plugin: plugin as unknown as Parameters<typeof createPluginContext>[0]['plugin'],
    signal: new AbortController().signal,
    messages: {},
    disposables: [],
    workspaceBinding: { workspaceId: 'ws-test', workspaceKey: '@notegen-default-workspace' },
  })
}

function resetWorkspaceStates(granted = true): void {
  networkMocks.authoritativeStates = Object.fromEntries(
    PLUGIN_IDS.map((id) => [id, makeWorkspaceState(id, granted)]),
  )
  PLUGIN_STORE_STATE.workspaceStates = {
    'ws-test': Object.fromEntries(
      PLUGIN_IDS.map((id) => [id, makeWorkspaceState(id, granted)]),
    ),
  }
}

async function catchCode(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise
  } catch (error) {
    return {
      code: isPluginError(error) ? error.code : (error as { code?: string })?.code,
      message: error instanceof Error ? error.message : String(error),
    }
  }
  return { message: '<no error thrown>' }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill
  })
  return { promise, resolve }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function waitForInvokeCalls(count: number): Promise<void> {
  for (let i = 0; i < 50 && mockInvoke.mock.calls.length < count; i++) {
    await flush()
  }
  expect(mockInvoke.mock.calls.length).toBe(count)
}

/** Route mockInvoke through the REAL web adapter and the REAL
 * network fetch handler with a stub HTTP fetch, so the test
 * proves what the production stack delivers to fetchNetwork. */
function useRealAdapter(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>): void {
  const registry = createHandlerRegistry()
  registry.register(
    'plugin_network_fetch',
    createPluginNetworkFetchHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }),
  )
  const adapter = createWebInvokeAdapter(registry)
  mockInvoke.mockImplementation((command: string, args?: Record<string, unknown>) =>
    adapter.invoke(command, args),
  )
}

function envelopeResponse(status: number, code: string, message: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({
      ok: false,
      error: { code, message, requestId: 'req-e4', retryable: false, details: {} },
    }),
  } as Response
}

describe('broker network fetch (E4)', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    __resetPluginKillSwitchOverrideForTests()
    __setTauriInternalsForTests(false)
    setPluginKillSwitchOverride(false)
    resetWorkspaceStates(true)
  })

  it('E4-29: sends pluginId and workspaceId in the invoke arguments', async () => {
    mockInvoke.mockResolvedValueOnce(RESPONSE)
    const context = makeContext('net-1')
    const result = await context.network.fetch({
      url: `${ORIGIN}/v1/notes`,
      method: 'GET',
      headers: { accept: 'application/json' },
      timeoutMs: 15_000,
    })
    expect(result).toEqual(RESPONSE)
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_network_fetch',
      expect.objectContaining({
        pluginId: 'net-1',
        workspaceId: 'ws-test',
        url: `${ORIGIN}/v1/notes`,
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: 15_000,
      }),
    )
  })

  it('E4-30: pre-fetch gate rejects without a grant and never invokes', async () => {
    // Revoke the STORE side only: the context guard reads the
    // authoritative side (still granted) and passes, so this pins
    // the pre-fetch assertPermission inside fetchNetwork.
    PLUGIN_STORE_STATE.workspaceStates['ws-test']['net-1'] = makeWorkspaceState('net-1', false)
    const context = makeContext('net-1')
    const { code } = await catchCode(
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
    )
    expect(code).toBe('PermissionDenied')
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it('E4-31: post-fetch re-check discards the response when the grant is revoked mid-fetch', async () => {
    mockInvoke.mockImplementationOnce(async () => {
      PLUGIN_STORE_STATE.workspaceStates['ws-test']['net-1'] = makeWorkspaceState('net-1', false)
      return RESPONSE
    })
    const context = makeContext('net-1')
    const { code, message } = await catchCode(
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
    )
    expect(code).toBe('PermissionDenied')
    expect(message).not.toContain('{"notes":[]}')
    expect(mockInvoke).toHaveBeenCalledTimes(1)
  })

  it('E4-32: the 5th request per plugin is QuotaExceeded without an invoke', async () => {
    const held = deferred<typeof RESPONSE>()
    mockInvoke.mockImplementation(() => held.promise)
    const context = makeContext('net-1')
    const inFlight = [
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
    ]
    await waitForInvokeCalls(4)
    const { code } = await catchCode(context.network.fetch({ url: `${ORIGIN}/v1/notes` }))
    expect(code).toBe('QuotaExceeded')
    expect(mockInvoke.mock.calls.length).toBe(4)
    held.resolve(RESPONSE)
    await expect(Promise.all(inFlight)).resolves.toEqual([RESPONSE, RESPONSE, RESPONSE, RESPONSE])
    // The counters return to 0: a further fetch invokes again.
    mockInvoke.mockImplementation(async () => RESPONSE)
    await expect(
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
    ).resolves.toEqual(RESPONSE)
    expect(mockInvoke.mock.calls.length).toBe(5)
  })

  it('E4-32: the 17th concurrent request globally is QuotaExceeded without an invoke', async () => {
    const held = deferred<typeof RESPONSE>()
    mockInvoke.mockImplementation(() => held.promise)
    const inFlight: Array<Promise<unknown>> = []
    for (const pluginId of ['net-1', 'net-2', 'net-3', 'net-4']) {
      const context = makeContext(pluginId)
      for (let i = 0; i < 4; i++) {
        inFlight.push(context.network.fetch({ url: `${ORIGIN}/v1/notes` }))
      }
    }
    await waitForInvokeCalls(16)
    const { code } = await catchCode(
      makeContext('net-5').network.fetch({ url: `${ORIGIN}/v1/notes` }),
    )
    expect(code).toBe('QuotaExceeded')
    expect(mockInvoke.mock.calls.length).toBe(16)
    held.resolve(RESPONSE)
    await expect(Promise.all(inFlight)).resolves.toHaveLength(16)
  })

  it.each([
    ['authorization', 'Bearer token'],
    ['Authorization', 'Bearer token'],
    ['proxy-authorization', 'Basic x'],
    ['x-csrf-token', 'tok-123'],
    ['X-CSRF-Token', 'tok-123'],
    ['cookie', 'session=abc'],
  ])('E4-33: forbidden header %s is PermissionDenied without an invoke', async (name, value) => {
    const context = makeContext('net-1')
    const { code } = await catchCode(
      context.network.fetch({
        url: `${ORIGIN}/v1/notes`,
        headers: { [name]: value },
      }),
    )
    expect(code).toBe('PermissionDenied')
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it('E4-33: an ordinary header still passes', async () => {
    mockInvoke.mockResolvedValueOnce(RESPONSE)
    const context = makeContext('net-1')
    await expect(
      context.network.fetch({
        url: `${ORIGIN}/v1/notes`,
        headers: { 'x-api-key': 'public-key' },
      }),
    ).resolves.toEqual(RESPONSE)
    expect(mockInvoke).toHaveBeenCalledTimes(1)
  })

  it('E4-34: a malformed proxy response is RuntimeFailure, a well-formed one passes through', async () => {
    // Malformed success data: the handler rejects the shape, and
    // the broker surfaces it as RuntimeFailure.
    useRealAdapter(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          url: `${ORIGIN}/v1/notes`,
          status: '200',
          headers: { 'content-type': 'application/json' },
          body: '{"notes":[]}',
        },
      }),
    }) as Response)
    const context = makeContext('net-1')
    const malformed = await catchCode(
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
    )
    expect(malformed.code).toBe('RuntimeFailure')
    expect(malformed.message).toBe('Plugin network response is not valid.')

    // Well-formed data passes through intact.
    useRealAdapter(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, data: RESPONSE }),
    }) as Response)
    await expect(
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
    ).resolves.toEqual(RESPONSE)
  })

  it.each([
    ['ssrf_rejected', 403, 'The resolved address is not a global unicast address.', 'PermissionDenied'],
    ['rate_limited', 429, 'Rate limit exceeded. Retry after 60 seconds.', 'RuntimeFailure'],
    ['payload_too_large', 413, 'The request body exceeds 2 MiB.', 'QuotaExceeded'],
    ['upstream_too_large', 502, 'The upstream response exceeds 2 MiB.', 'RuntimeFailure'],
    ['upstream_error', 502, 'The upstream host refused the connection.', 'RuntimeFailure'],
    ['upstream_too_many_redirects', 502, 'Too many redirects.', 'RuntimeFailure'],
    ['plugin_phase_off', 403, 'Plugin network fetch requires phase p3.', 'PermissionDenied'],
    ['plugin_disabled', 503, 'Plugins are disabled by the kill switch.', 'UnavailableOnPlatform'],
    ['not_found', 404, 'The plugin is not installed.', 'NotFound'],
    ['validation_failed', 400, 'The request URL is invalid.', 'InvalidPath'],
  ])(
    'E4-35: envelope %s maps to %s through the real adapter (E4-OPEN-1)',
    async (code, status, message, expected) => {
      useRealAdapter(async () => envelopeResponse(status, code, message))
      const context = makeContext('net-1')
      const caught = await catchCode(
        context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
      )
      expect(caught.code).toBe(expected)
      expect(caught.message).toContain(`(${code})`)
      expect(caught.message).toContain(message)
    },
  )

  it('E4-35: an unknown envelope code stays RuntimeFailure with the original message', async () => {
    useRealAdapter(async () => envelopeResponse(502, 'weird_new_code', 'Something new happened.'))
    const context = makeContext('net-1')
    const caught = await catchCode(
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
    )
    expect(caught.code).toBe('RuntimeFailure')
    expect(caught.message).toContain('(weird_new_code)')
    expect(caught.message).toContain('Something new happened.')
  })

  it('E4-35: a handler timeout maps to Timeout end to end', async () => {
    // Real timers: AbortSignal.timeout is not driven by vitest
    // fake timers in this environment. timeoutMs 1000 gives a
    // handler timeout of 6000; the fetch hangs until the signal
    // aborts, and the broker maps the coded timeout to Timeout.
    useRealAdapter(async (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        })
      }),
    )
    const context = makeContext('net-1')
    const caught = await catchCode(
      context.network.fetch({
        url: `${ORIGIN}/v1/notes`,
        timeoutMs: 1_000,
      }),
    )
    expect(caught.code).toBe('Timeout')
    expect(caught.message).toContain('(timeout)')
  }, 15_000)

  it('E4-35 negative control (E4-OPEN-1): when the adapter replaces the handler error with backend_error, the mapping collapses to generic RuntimeFailure', async () => {
    // This is what the OLD adapter did to the E3-pattern plain
    // Error: the envelope code and the server message are both
    // gone before fetchNetwork ever sees them, so the table
    // cannot distinguish ssrf_rejected from rate_limited.
    mockInvoke.mockRejectedValueOnce(
      capabilityError(
        'backend_error',
        'invoke',
        'plugin_network_fetch',
        'web',
        'Backend handler failed.',
      ),
    )
    const context = makeContext('net-1')
    const caught = await catchCode(
      context.network.fetch({ url: `${ORIGIN}/v1/notes` }),
    )
    expect(caught.code).toBe('RuntimeFailure')
    expect(caught.message).not.toContain('ssrf_rejected')
    expect(caught.message).toContain('Backend handler failed.')
  })

  it('E4-37: invokePluginCapability lets network.fetch through at effective phase p3', async () => {
    mockInvoke.mockResolvedValueOnce(RESPONSE)
    const result = await invokePluginCapability(
      'net-1',
      'network.fetch',
      { url: `${ORIGIN}/v1/notes` },
      undefined,
      { workspaceId: 'ws-test', workspaceKey: '@notegen-default-workspace' },
    )
    expect(result).toEqual(RESPONSE)
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_network_fetch',
      expect.objectContaining({ pluginId: 'net-1', workspaceId: 'ws-test' }),
    )
  })

  it('E4-37: ai.generate and ai.cancel pass the phase gate at p3 (they fail later on their own validation)', async () => {
    const generate = await catchCode(
      invokePluginCapability(
        'net-1',
        'ai.generate',
        {},
        undefined,
        { workspaceId: 'ws-test', workspaceKey: '@notegen-default-workspace' },
      ),
    )
    expect(generate.code).toBe('InvalidPath')
    expect(generate.message).not.toContain('is not available in phase')
    const cancel = await catchCode(
      invokePluginCapability(
        'net-1',
        'ai.cancel',
        {},
        undefined,
        { workspaceId: 'ws-test', workspaceKey: '@notegen-default-workspace' },
      ),
    )
    expect(cancel.code).toBe('InvalidPath')
    expect(cancel.message).not.toContain('is not available in phase')
  })
})
