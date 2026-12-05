// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Markdown link rendering for the editor (D3): the upstream Link
// renderMarkdown emits the href verbatim, so a note link whose file
// name contains a space ("Catatan 1.md") serialized as
// "[text](Catatan 1.md)", which no CommonMark parser reads back as a
// link. This module encodes the href (idempotently, so repeated saves
// never double-encode) and escapes bracket characters in the link
// text, so a saved link round-trips through the editor's own parser.
//
// Run: `pnpm vitest run --project unit src/app/core/main/editor/markdown/link-markdown.spec.ts`
// from the repo root.

import type { JSONContent, MarkdownRendererHelpers } from '@tiptap/core'

export function escapeMarkdownLinkText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]')
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function encodeMarkdownLinkHref(href: string): string {
  // Decode first: a href already stored percent-encoded
  // ("Catatan%201.md") must survive repeated saves unchanged.
  // encodeURI alone would turn "%20" into "%2520" and break the link
  // on the next reload.
  return encodeURI(safeDecodeURIComponent(href))
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
}

export function renderMarkdownLink(node: JSONContent, helpers: MarkdownRendererHelpers): string {
  const attrs = node.attrs ?? {}
  const href = typeof attrs.href === 'string' ? attrs.href : ''
  const title = typeof attrs.title === 'string' ? attrs.title : ''
  const text = escapeMarkdownLinkText(helpers.renderChildren(node))
  const encodedHref = encodeMarkdownLinkHref(href)
  return title ? `[${text}](${encodedHref} "${title}")` : `[${text}](${encodedHref})`
}
