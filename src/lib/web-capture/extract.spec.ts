// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for normalizeCanonicalUrl in src/lib/web-capture/extract.ts
// (Fase 2, DA-21-14): C0 control characters must be stripped before the
// scheme test, so a `javascript:` URL hidden behind a leading control
// character is rejected the same way a plain one is.
//
// Runner: Vitest, unit project (vitest run --project unit). The suite
// exercises the pure URL helper only; no test touches the DOM,
// navigation, storage, or the network.

import { describe, expect, it } from 'vitest'

import { normalizeCanonicalUrl } from './extract'

const FINAL_URL = 'https://example.com/articles/hello'

describe('normalizeCanonicalUrl (DA-21-14)', () => {
  it('rejects a plain javascript: URL', () => {
    expect(normalizeCanonicalUrl('javascript:alert(1)', FINAL_URL)).toBeUndefined()
  })

  it('rejects a javascript: URL hidden behind a leading C0 control character', () => {
    expect(normalizeCanonicalUrl('\u0001javascript:alert(1)', FINAL_URL)).toBeUndefined()
    expect(normalizeCanonicalUrl('\u000bjavascript:alert(1)', FINAL_URL)).toBeUndefined()
    expect(normalizeCanonicalUrl('\u001fjavascript:alert(1)', FINAL_URL)).toBeUndefined()
  })

  it('rejects a data: URL hidden behind a leading C0 control character', () => {
    expect(normalizeCanonicalUrl('\u0002data:text/html,<script>', FINAL_URL)).toBeUndefined()
  })

  it('still normalizes an ordinary same-host canonical URL', () => {
    expect(normalizeCanonicalUrl('/articles/hello?utm_source=x', FINAL_URL)).toBe(
      'https://example.com/articles/hello',
    )
  })

  it('strips an embedded C0 character from an otherwise valid URL', () => {
    expect(normalizeCanonicalUrl('/articles/he\u0001llo', FINAL_URL)).toBe(
      'https://example.com/articles/hello',
    )
  })
})
