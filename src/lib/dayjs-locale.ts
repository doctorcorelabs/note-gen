// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Day.js locale mapping (DA-16-08, G-F2-6 W8).
//
// One module owns the mapping from a locale identifier to a dayjs
// locale, so the three copies of formatRelativeTime (chat-empty,
// chat-header, mobile-chat-header) and the two layout switches (core,
// mobile) can no longer drift apart. The mapping accepts locale
// CODES first and display names (autonyms) second: the settings store
// keeps the AI output language as a display name while the layouts
// pass UI locale codes, and both spellings resolve to the same dayjs
// locale.
//
// Traditional Chinese ('繁體中文' / 'zh-TW' / 'zh-HK') maps to the
// dayjs 'zh-tw' locale, which the three old copies never handled.
// Unknown, empty, or plugin locales resolve explicitly to 'en'; the
// old layout switch left the previous global dayjs locale in place
// (default: break), so a stale locale could linger.
//
// Open decision (recorded, not guessed here): relative time in the
// chat lists currently follows the AI OUTPUT language from the
// settings store, not the UI locale. Whether that is the intended
// behavior is undecided; this module preserves each call site's
// input exactly and only unifies the mapping.

import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import 'dayjs/locale/de'
import 'dayjs/locale/en'
import 'dayjs/locale/ja'
import 'dayjs/locale/pt-br'
import 'dayjs/locale/zh-cn'
import 'dayjs/locale/zh-tw'

dayjs.extend(relativeTime)

const DAYJS_LOCALE_BY_ID: Readonly<Record<string, string>> = {
  // Locale codes (UI locale codes and BCP 47 spellings).
  en: 'en',
  zh: 'zh-cn',
  'zh-cn': 'zh-cn',
  'zh-tw': 'zh-tw',
  'zh-hk': 'zh-tw',
  ja: 'ja',
  'pt-br': 'pt-br',
  pt: 'pt-br',
  de: 'de',
  // Display names (autonyms) kept by the settings store for the AI
  // output language (record.chat.note.outputLanguage*).
  English: 'en',
  '简体中文': 'zh-cn',
  '繁體中文': 'zh-tw',
  '日本語': 'ja',
  'Português': 'pt-br',
  Deutsch: 'de',
}

export function resolveDayjsLocale(locale: string | null | undefined): string {
  if (!locale) return 'en'
  return DAYJS_LOCALE_BY_ID[locale] ?? DAYJS_LOCALE_BY_ID[locale.toLowerCase()] ?? 'en'
}

export function formatRelativeTime(timestamp: number, locale: string): string {
  return dayjs(timestamp).locale(resolveDayjsLocale(locale)).fromNow()
}

export function applyDayjsLocale(locale: string | null | undefined): void {
  dayjs.locale(resolveDayjsLocale(locale))
}
