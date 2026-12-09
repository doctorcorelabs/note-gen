// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the broker workspace calls (desain E3 seksi 3.7
// butir 2 and seksi 3.5 butir 6).
//
// Runner: Vitest, unit project (vitest run --project unit).
//
// The platform invoke, workspace path, plugin store, article
// store, and setting store are mocked; no test sends real HTTP.
// The build phase is mocked to 'p1' with the kill-switch
// override cleared so the G3 seam lets the calls through.
//
// What is pinned here:
// - Every workspace plugin call carries the opaque workspaceId
//   from getCurrentWorkspaceSnapshot: read/list (GET query),
//   write/delete/move/open-or-create, attachment read/create,
//   and preview-chunk.
// - Every workspace plugin call also carries pluginId in the
//   invoke arguments (desain E3 seksi 3.7 butir 2): the server
//   requires it as a query field for GET and a body field for
//   mutations, and answers 400 without it. The web adapter
//   turns GET arguments into the query string and mutation
//   arguments into the JSON body, so the field asserted here is
//   the field the server sees.
// - Note revisions are strings end to end: notes.read returns
//   the server revision string, notes.write sends
//   expectedRevision as a string and returns a string revision,
//   and notes.delete sends expectedRevision as a string.
// - Storage calls do NOT gain a workspaceId field: the workspace
//   scope already travels inside the composite storage key.

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __setTauriInternalsForTests } from '@/lib/platform/detect'

import {
  __resetPluginKillSwitchOverrideForTests,
  setPluginKillSwitchOverride,
} from './plugin-kill-switch'

// The manifest fingerprint is JSON [1, id, version, contentHash,
// source, sourceIdentity]; a marketplace plugin without a
// publisher key gets '@unknown-marketplace-source'. The grants
// in the stubbed store must carry exactly this fingerprint.
const PLUGIN_FINGERPRINT = JSON.stringify([
  1,
  'notes-plugin',
  '1.0.0',
  'sha256:notes',
  'marketplace',
  '@unknown-marketplace-source',
])

const PLUGIN = {
  manifest: {
    id: 'notes-plugin',
    name: 'Notes',
    version: '1.0.0',
    apiVersion: '1',
    minAppVersion: '0.1.0',
    platforms: ['desktop'],
    permissions: {
      'notes.read': { scope: 'workspace-folder', optional: false },
      'notes.write': { scope: 'workspace-folder', optional: false },
      'notes.delete': { scope: 'workspace-folder', optional: false },
      'notes.list': { scope: 'workspace-folder', optional: false },
      'notes.create': { scope: 'workspace-folder', optional: false },
      'notes.open': { scope: 'workspace-folder', optional: false },
      'notes.move': { scope: 'workspace-folder', optional: false },
      'attachments.read': { scope: 'workspace-folder', optional: false },
      'attachments.create': { scope: 'workspace-folder', optional: false },
    },
    contributes: {},
  },
  source: 'marketplace',
  activeVersion: '1.0.0',
  pendingActivation: false,
  installedAt: '2026-09-01T00:00:00.000Z',
  contentHash: 'sha256:notes',
  verified: false,
}

function grant(permission: string): Record<string, unknown> {
  return {
    permission,
    granted: true,
    paths: [''],
    manifestFingerprint: PLUGIN_FINGERPRINT,
  }
}

const WORKSPACE_STATE = {
  enablement: 'workspace',
  enabledFingerprint: PLUGIN_FINGERPRINT,
  permissions: {
    'notes.read': grant('notes.read'),
    'notes.write': grant('notes.write'),
    'notes.delete': grant('notes.delete'),
    'notes.list': grant('notes.list'),
    'notes.create': grant('notes.create'),
    'notes.open': grant('notes.open'),
    'notes.move': grant('notes.move'),
    'attachments.read': grant('attachments.read'),
    'attachments.create': grant('attachments.create'),
  },
  settings: {},
}

const PLUGIN_STORE_STATE = {
  currentWorkspaceId: 'ws-test',
  currentWorkspaceKey: '@notegen-default-workspace',
  installed: [PLUGIN],
  workspaceStates: { 'ws-test': { 'notes-plugin': WORKSPACE_STATE } },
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

const platformMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}))

const mockInvoke = platformMocks.invoke

vi.mock('@/lib/platform', async () => {
  const detect = await import('@/lib/platform/detect')
  return {
    platform: {
      invoke: {
        invoke: (...args: unknown[]) => platformMocks.invoke(...args),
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
  readAuthoritativePluginWorkspaceState: async () => WORKSPACE_STATE,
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
  PLUGIN_WEB_PHASE: 'p1',
}))

import { createPluginContext, invokePluginCapability, readPluginPreviewChunk } from './broker'
import { registerEditorPathWriteTransactionRunner } from '@/lib/editor-deactivation'

// mutateClosedNotes runs note mutations inside the article path
// write transaction; the real runner is registered by the editor,
// so the test registers a pass-through runner that reports no
// queued editor save.
registerEditorPathWriteTransactionRunner(async (_path, transaction) =>
  transaction({ hasQueuedSave: () => false }),
)

function makeContext(): ReturnType<typeof createPluginContext> {
  return createPluginContext({
    plugin: PLUGIN as unknown as Parameters<typeof createPluginContext>[0]['plugin'],
    signal: new AbortController().signal,
    messages: {},
    disposables: [],
    workspaceBinding: { workspaceId: 'ws-test', workspaceKey: '@notegen-default-workspace' },
  })
}

describe('broker workspace calls (E3)', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    __resetPluginKillSwitchOverrideForTests()
    __setTauriInternalsForTests(false)
    setPluginKillSwitchOverride(false)
  })

  it('notes.read sends workspaceId and returns a string revision', async () => {
    mockInvoke.mockResolvedValueOnce({ path: 'a.md', revision: 'rev-abc', content: 'hi' })
    const context = makeContext()
    const note = await context.notes.read({ path: 'a.md' })
    expect(note.revision).toBe('rev-abc')
    expect(typeof note.revision).toBe('string')
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_read_workspace_note',
      expect.objectContaining({ pluginId: 'notes-plugin', workspaceId: 'ws-test', relativePath: 'a.md' }),
    )
  })

  it('notes.list sends workspaceId', async () => {
    mockInvoke.mockResolvedValueOnce({ entries: [], truncated: false })
    const context = makeContext()
    await context.notes.list({ folder: '', recursive: false, limit: 200 })
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_list_workspace_notes',
      expect.objectContaining({ pluginId: 'notes-plugin', workspaceId: 'ws-test' }),
    )
  })

  it('notes.write sends workspaceId and a string expectedRevision, and returns a string revision', async () => {
    mockInvoke.mockResolvedValueOnce({ path: 'a.md', revision: 'rev-def', created: false })
    const context = makeContext()
    const result = await context.notes.write({ path: 'a.md', content: 'x', expectedRevision: 'rev-abc' })
    expect(result.revision).toBe('rev-def')
    expect(typeof result.revision).toBe('string')
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_write_workspace_note',
      expect.objectContaining({ pluginId: 'notes-plugin', workspaceId: 'ws-test', relativePath: 'a.md', expectedRevision: 'rev-abc' }),
    )
  })

  it('notes.delete sends workspaceId and a string expectedRevision', async () => {
    mockInvoke.mockResolvedValueOnce(undefined)
    const context = makeContext()
    await context.notes.delete({ path: 'a.md', expectedRevision: 'rev-abc' })
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_delete_workspace_note',
      expect.objectContaining({ pluginId: 'notes-plugin', workspaceId: 'ws-test', relativePath: 'a.md', expectedRevision: 'rev-abc' }),
    )
  })

  it('notes.move sends workspaceId', async () => {
    mockInvoke.mockResolvedValueOnce(undefined)
    const context = makeContext()
    await context.notes.move({ from: 'a.md', to: 'b.md' })
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_move_workspace_note',
      expect.objectContaining({ pluginId: 'notes-plugin', workspaceId: 'ws-test', from: 'a.md', to: 'b.md' }),
    )
  })

  it('attachments.read and create send workspaceId', async () => {
    mockInvoke.mockResolvedValueOnce({ path: 'a.png', size: 10, base64: 'AAAA' })
    const context = makeContext()
    await context.attachments.read({ path: 'a.png' })
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_read_attachment',
      expect.objectContaining({ pluginId: 'notes-plugin', workspaceId: 'ws-test', relativePath: 'a.png' }),
    )
    mockInvoke.mockResolvedValueOnce({ path: 'b.png', size: 10 })
    await context.attachments.create({ path: 'b.png', base64: 'AAAA' })
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_create_attachment',
      expect.objectContaining({ pluginId: 'notes-plugin', workspaceId: 'ws-test', relativePath: 'b.png' }),
    )
  })

  it('notes.openOrCreate sends pluginId', async () => {
    mockInvoke.mockResolvedValueOnce({ status: 'created', path: 'a.md' })
    const context = makeContext()
    const result = await context.notes.openOrCreate({
      path: 'a.md',
      initialContent: 'x',
      idempotencyKey: 'k1',
      workspaceId: 'ws-test',
      conflict: 'open-existing',
      create: true,
      open: false,
    })
    expect(result.status).toBe('created')
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_open_or_create_note',
      expect.objectContaining({ pluginId: 'notes-plugin', workspaceId: 'ws-test', relativePath: 'a.md', idempotencyKey: 'k1' }),
    )
  })

  it('preview-chunk sends pluginId', async () => {
    mockInvoke.mockResolvedValueOnce('AAAA')
    const chunk = await readPluginPreviewChunk(
      'notes-plugin',
      { workspaceId: 'ws-test', workspaceKey: '@notegen-default-workspace' },
      PLUGIN_FINGERPRINT,
      'a',
      0,
      10,
    )
    expect(chunk).toEqual(new Uint8Array([0, 0, 0]))
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_read_preview_chunk',
      expect.objectContaining({ pluginId: 'notes-plugin', workspaceId: 'ws-test', relativePath: 'a', offset: 0, length: 10 }),
    )
  })

  it('storage calls carry the workspace scope in the key, not a workspaceId field', async () => {
    mockInvoke.mockResolvedValueOnce({ found: false })
    const context = makeContext()
    await context.storage.workspace.get('k1')
    expect(mockInvoke).toHaveBeenCalledWith(
      'plugin_storage_get',
      expect.objectContaining({ pluginId: 'notes-plugin', key: 'workspace:ws-test:notes-plugin:k1' }),
    )
    expect(mockInvoke.mock.calls[0][1]).not.toHaveProperty('workspaceId')
  })
})

describe('phase gate at the head of invokePluginCapability (E4-37, reject side)', () => {
  // This file mocks the build phase to 'p1', so with the E4 gate
  // implemented the effective phase is p1: the three p3 methods
  // are rejected here, before dispatch, and p1/p2 methods pass
  // the gate unchanged. The allow side at p3 is pinned in
  // broker-network-fetch.spec.ts, which mocks the phase to 'p3'.
  beforeEach(() => {
    mockInvoke.mockReset()
    __resetPluginKillSwitchOverrideForTests()
    __setTauriInternalsForTests(false)
    setPluginKillSwitchOverride(false)
  })

  const binding = { workspaceId: 'ws-test', workspaceKey: '@notegen-default-workspace' }

  it.each(['network.fetch', 'ai.generate', 'ai.cancel'] as const)(
    'rejects %s at effective phase p1 with PermissionDenied',
    async (method) => {
      let caught: unknown
      try {
        await invokePluginCapability('notes-plugin', method, {}, undefined, binding)
      } catch (error) {
        caught = error
      }
      expect((caught as { code?: string })?.code).toBe('PermissionDenied')
      expect(caught instanceof Error ? caught.message : '').toContain(
        `Plugin method ${method} is not available in phase p1`,
      )
      expect(mockInvoke).not.toHaveBeenCalled()
    },
  )

  it('lets a p1 method past the gate', async () => {
    mockInvoke.mockResolvedValueOnce({ path: 'a.md', revision: 'rev-abc', content: 'hi' })
    const note = await invokePluginCapability(
      'notes-plugin',
      'notes.read',
      { path: 'a.md' },
      undefined,
      binding,
    )
    expect((note as { revision?: string }).revision).toBe('rev-abc')
    expect(mockInvoke).toHaveBeenCalledTimes(1)
  })
})
