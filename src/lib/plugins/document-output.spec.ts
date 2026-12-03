// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Specs for the web adapters in document-output (DA14-N16, F8 seksi 4.1):
// the browser download adapter for file exports and the graceful
// clipboard degradation when rich-text clipboard is unavailable.
// Runs in the node environment, so browser globals are stubbed per test.
// The platform registry has no adapters registered in this environment,
// so the platform barrel is mocked with a stub platform object (the
// pattern used by markdown-export.spec.ts).
//
// Run: `pnpm vitest run --project unit src/lib/plugins/document-output.spec.ts`
// from the repo root.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const platformMocks = vi.hoisted(() => ({
  clipboardWriteText: vi.fn(async (text: string) => { void text }),
  clipboardWriteHtml: vi.fn(async (html: string, text: string) => { void html; void text }),
  dialogSave: vi.fn(async () => null as string | null),
  fsWriteFile: vi.fn(async () => {}),
}))

vi.mock('@/lib/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform')>()
  return {
    ...actual,
    platform: {
      clipboard: {
        writeText: platformMocks.clipboardWriteText,
        writeHtml: platformMocks.clipboardWriteHtml,
      },
      dialog: { save: platformMocks.dialogSave },
      fs: { writeFile: platformMocks.fsWriteFile },
      os: { platform: () => 'web' },
    },
  }
})

vi.mock('@/lib/markdown/export-document', () => ({
  buildAdvancedHtmlDocument: vi.fn(async ({ markdown, title }: { markdown: string; title: string }) => ({
    html: `<html><head><title>${title}</title></head><body>${markdown}</body></html>`,
    warnings: [],
  })),
}))

vi.mock('@/lib/markdown/export-rich-text', () => ({
  buildAdvancedRichText: vi.fn(async () => ({
    html: '<rich>html</rich>',
    text: 'plain text',
    warnings: [],
  })),
}))

vi.mock('./documents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./documents')>()
  return { ...actual, sanitizeDocumentHtml: (html: string) => html }
})

import { copyPluginHtml, exportPluginFile, exportPluginHtml, writePluginClipboard } from './document-output'
import { withPluginUserAction } from './user-actions'

const PLUGIN = 'test-plugin'
const OWNER = () => new AbortController().signal
const GUARD = async () => {}

function fakeServices() {
  return {
    capture: vi.fn(async () => ({
      snapshot: { editorId: 'ed1', documentId: 'doc1', revision: 3, format: 'markdown' as const, text: '# Hello' },
      path: '/notes/hello.md',
    })),
    guard: vi.fn(async () => {}),
    readAttachment: vi.fn(async () => { throw new Error('no attachment') }),
  }
}

describe('document-output web adapters (DA14-N16)', () => {
  const navigatorWriteText = vi.fn(async () => {})
  const navigatorWrite = vi.fn(async () => {})
  const createObjectURL = vi.fn((blob: Blob) => { void blob; return 'blob:fake-url' })
  const revokeObjectURL = vi.fn()
  const clicks: { href: string; download: string }[] = []
  const anchor = {
    href: '',
    download: '',
    click: vi.fn(() => { clicks.push({ href: anchor.href, download: anchor.download }) }),
    remove: vi.fn(),
  }
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    navigatorWriteText.mockClear()
    navigatorWrite.mockClear()
    createObjectURL.mockClear()
    revokeObjectURL.mockClear()
    anchor.click.mockClear()
    anchor.remove.mockClear()
    platformMocks.clipboardWriteText.mockClear()
    platformMocks.clipboardWriteHtml.mockClear()
    clicks.length = 0
    anchor.href = ''
    anchor.download = ''
    vi.stubGlobal('document', {
      createElement: vi.fn(() => anchor),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    })
    vi.stubGlobal('navigator', { clipboard: { writeText: navigatorWriteText, write: navigatorWrite }, userAgent: 'node' })
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL })
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    warnSpy.mockRestore()
  })

  it('exportHtml on web triggers a browser download and reports saved', async () => {
    const services = fakeServices()
    const result = await withPluginUserAction(PLUGIN, () => exportPluginHtml(PLUGIN, OWNER(), {
      editorId: 'ed1', expectedRevision: 3, fileName: 'hello',
    }, services))
    expect(result).toEqual({ editorId: 'ed1', documentId: 'doc1', revision: 3, saved: true, warnings: [] })
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    const blob = createObjectURL.mock.calls[0][0] as Blob
    expect(blob.type).toBe('text/html')
    expect(await blob.text()).toContain('# Hello')
    expect(clicks).toEqual([{ href: 'blob:fake-url', download: 'hello.html' }])
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake-url')
  })

  it('exportHtml keeps an explicit .html file name unchanged', async () => {
    const services = fakeServices()
    await withPluginUserAction(PLUGIN, () => exportPluginHtml(PLUGIN, OWNER(), {
      editorId: 'ed1', expectedRevision: 3, fileName: 'report.html',
    }, services))
    expect(clicks[0].download).toBe('report.html')
  })

  it('copyHtml source on web writes plain HTML to the clipboard', async () => {
    const services = fakeServices()
    const result = await withPluginUserAction(PLUGIN, () => copyPluginHtml(PLUGIN, OWNER(), {
      editorId: 'ed1', expectedRevision: 3, format: 'source',
    }, services))
    expect(result.copied).toBe(true)
    expect(platformMocks.clipboardWriteText).toHaveBeenCalledTimes(1)
    expect(String(platformMocks.clipboardWriteText.mock.calls[0][0])).toContain('# Hello')
  })

  it('copyHtml rich-text on web without ClipboardItem degrades to plain text with a warning', async () => {
    const services = fakeServices()
    const result = await withPluginUserAction(PLUGIN, () => copyPluginHtml(PLUGIN, OWNER(), {
      editorId: 'ed1', expectedRevision: 3, format: 'rich-text',
    }, services))
    expect(result.copied).toBe(true)
    expect(platformMocks.clipboardWriteHtml).not.toHaveBeenCalled()
    expect(platformMocks.clipboardWriteText).toHaveBeenCalledWith('plain text')
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'rich-text-content-omitted' }))
  })

  it('copyHtml rich-text on web with ClipboardItem writes rich content', async () => {
    vi.stubGlobal('ClipboardItem', class {
      constructor(public readonly items: Record<string, Blob>) {}
    })
    const services = fakeServices()
    const result = await withPluginUserAction(PLUGIN, () => copyPluginHtml(PLUGIN, OWNER(), {
      editorId: 'ed1', expectedRevision: 3, format: 'rich-text',
    }, services))
    expect(result.copied).toBe(true)
    expect(platformMocks.clipboardWriteHtml).toHaveBeenCalledTimes(1)
    expect(platformMocks.clipboardWriteText).not.toHaveBeenCalled()
    expect(result.warnings).toEqual([])
  })

  it('writePluginClipboard on web without ClipboardItem falls back to plain text', async () => {
    await withPluginUserAction(PLUGIN, () => writePluginClipboard(PLUGIN, OWNER(), {
      text: 'Hi', html: '<b>Hi</b>',
    }, GUARD))
    expect(navigatorWriteText).toHaveBeenCalledWith('Hi')
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it('writePluginClipboard on web with ClipboardItem writes rich content', async () => {
    vi.stubGlobal('ClipboardItem', class {
      constructor(public readonly items: Record<string, Blob>) {}
    })
    await withPluginUserAction(PLUGIN, () => writePluginClipboard(PLUGIN, OWNER(), {
      text: 'Hi', html: '<b>Hi</b>',
    }, GUARD))
    expect(navigatorWrite).toHaveBeenCalledTimes(1)
    expect(navigatorWriteText).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('exportPluginFile on web triggers a download with the requested mime type', async () => {
    const result = await withPluginUserAction(PLUGIN, () => exportPluginFile(PLUGIN, OWNER(), {
      fileName: 'notes.txt', mimeType: 'text/plain', text: 'hello',
    }, GUARD))
    expect(result).toEqual({ saved: true })
    const blob = createObjectURL.mock.calls[0][0] as Blob
    expect(blob.type).toBe('text/plain')
    expect(await blob.text()).toBe('hello')
    expect(clicks).toEqual([{ href: 'blob:fake-url', download: 'notes.txt' }])
  })

  it('exportPluginFile on web accepts base64 content', async () => {
    const result = await withPluginUserAction(PLUGIN, () => exportPluginFile(PLUGIN, OWNER(), {
      fileName: 'a.bin', mimeType: 'application/octet-stream', base64: 'aGk=',
    }, GUARD))
    expect(result).toEqual({ saved: true })
    const blob = createObjectURL.mock.calls[0][0] as Blob
    expect(await blob.text()).toBe('hi')
  })

  it('exportHtml still requires a user action first', async () => {
    const services = fakeServices()
    await expect(exportPluginHtml(PLUGIN, OWNER(), {
      editorId: 'ed1', expectedRevision: 3, fileName: 'hello',
    }, services)).rejects.toThrowError()
  })
})
