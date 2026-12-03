// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Regression tests for DA21-14 (SEMENTARA-49): toAbsoluteUrl must reject
// scheme-obfuscated URLs. The WHATWG URL parser strips leading C0
// controls and removes tab, LF, and CR anywhere before reading the
// scheme, so '\x01javascript:' parses as javascript: unless the scheme
// test runs on the compacted view first.

import { describe, expect, it } from 'vitest'
import { normalizeCanonicalUrl, toAbsoluteUrl } from './extract'

const BASE = 'https://example.com/article'
const FINAL_URL = 'https://example.com/articles/hello'

describe('toAbsoluteUrl (DA21-14)', () => {
  it.each([
    ['\x01javascript:alert(1)', 'leading C0'],
    ['\x00javascript:alert(1)', 'leading NUL'],
    ['\x0ejava\tscript:alert(1)', 'C0 plus tab inside scheme'],
    ['java\tscript:alert(1)', 'tab inside scheme'],
    ['javasc\nript:alert(1)', 'newline inside scheme'],
    ['javasc\rript:alert(1)', 'CR inside scheme'],
    ['\x1fdata:text/html,<script>alert(1)</script>', 'C0 plus data:'],
    ['\x01blob:https://example.com/x', 'C0 plus blob:'],
  ])('rejects obfuscated blocked scheme: %s', (input) => {
    expect(toAbsoluteUrl(input, BASE)).toBe('')
  })

  it.each([
    ['javascript:alert(1)'],
    ['JaVaScRiPt:alert(1)'],
    ['  javascript:alert(1)'],
    ['data:text/html,<script>alert(1)</script>'],
    ['blob:https://example.com/x'],
  ])('rejects plain blocked scheme: %s', (input) => {
    expect(toAbsoluteUrl(input, BASE)).toBe('')
  })

  it('resolves legitimate URLs and keeps spaces encoded, not stripped', () => {
    expect(toAbsoluteUrl('https://example.com/path', BASE)).toBe('https://example.com/path')
    expect(toAbsoluteUrl('/relative/path', BASE)).toBe('https://example.com/relative/path')
    expect(toAbsoluteUrl('//cdn.example.com/x.png', BASE)).toBe('https://cdn.example.com/x.png')
    expect(toAbsoluteUrl('https://example.com/a b', BASE)).toBe('https://example.com/a%20b')
    expect(toAbsoluteUrl('?q=hello world', BASE)).toBe('https://example.com/article?q=hello%20world')
  })

  it('returns empty for empty or unparsable input', () => {
    expect(toAbsoluteUrl('', BASE)).toBe('')
    expect(toAbsoluteUrl('   ', BASE)).toBe('')
    expect(toAbsoluteUrl('http://[invalid', BASE)).toBe('')
  })
})

describe('normalizeCanonicalUrl hostname guard (DA21-14 mitigation)', () => {
  it('rejects a javascript: canonical even if toAbsoluteUrl let it through', () => {
    expect(normalizeCanonicalUrl('\x01javascript:alert(1)', BASE)).toBeUndefined()
    expect(normalizeCanonicalUrl('javascript:alert(1)', BASE)).toBeUndefined()
  })

  it('rejects cross-hostname canonicals and accepts same-hostname ones', () => {
    expect(normalizeCanonicalUrl('https://other.example/x', BASE)).toBeUndefined()
    expect(normalizeCanonicalUrl('https://example.com/x?utm_source=y', BASE)).toBe('https://example.com/x')
  })
})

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
