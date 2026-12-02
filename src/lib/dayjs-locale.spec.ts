// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Spec for the shared dayjs locale mapping (DA-16-08, G-F2-6 W8).
// Runner: Vitest, unit project (vitest run --project unit).

import dayjs from 'dayjs'
import { describe, expect, it, afterEach } from 'vitest'
import {
  applyDayjsLocale,
  formatRelativeTime,
  resolveDayjsLocale,
} from './dayjs-locale'

describe('resolveDayjsLocale', () => {
  it('maps UI locale codes', () => {
    expect(resolveDayjsLocale('en')).toBe('en')
    expect(resolveDayjsLocale('zh')).toBe('zh-cn')
    expect(resolveDayjsLocale('ja')).toBe('ja')
    expect(resolveDayjsLocale('pt-BR')).toBe('pt-br')
    expect(resolveDayjsLocale('de')).toBe('de')
  })

  it('maps Traditional Chinese codes to zh-tw, never zh-cn', () => {
    expect(resolveDayjsLocale('zh-TW')).toBe('zh-tw')
    expect(resolveDayjsLocale('zh-HK')).toBe('zh-tw')
    expect(resolveDayjsLocale('繁體中文')).toBe('zh-tw')
  })

  it('maps AI output-language display names (autonyms)', () => {
    expect(resolveDayjsLocale('English')).toBe('en')
    expect(resolveDayjsLocale('简体中文')).toBe('zh-cn')
    expect(resolveDayjsLocale('日本語')).toBe('ja')
    expect(resolveDayjsLocale('Português')).toBe('pt-br')
    expect(resolveDayjsLocale('Deutsch')).toBe('de')
  })

  it('falls back to en for unknown, empty, or missing locales', () => {
    expect(resolveDayjsLocale('fr')).toBe('en')
    expect(resolveDayjsLocale('id')).toBe('en')
    expect(resolveDayjsLocale('')).toBe('en')
    expect(resolveDayjsLocale(null)).toBe('en')
    expect(resolveDayjsLocale(undefined)).toBe('en')
  })
})

describe('formatRelativeTime', () => {
  it('renders Traditional Chinese for zh-TW (not Simplified)', () => {
    const recent = Date.now() - 1000
    expect(formatRelativeTime(recent, 'zh-TW')).toBe('幾秒前')
    expect(formatRelativeTime(recent, '繁體中文')).toBe('幾秒前')
    expect(formatRelativeTime(recent, 'zh')).toBe('几秒前')
  })

  it('renders English for unknown locales', () => {
    expect(formatRelativeTime(Date.now() - 1000, 'fr')).toBe('a few seconds ago')
  })
})

describe('applyDayjsLocale', () => {
  afterEach(() => {
    dayjs.locale('en')
  })

  it('sets the global locale and never leaves a stale one', () => {
    applyDayjsLocale('zh-TW')
    expect(dayjs.locale()).toBe('zh-tw')
    applyDayjsLocale('xx-unknown')
    expect(dayjs.locale()).toBe('en')
  })
})
