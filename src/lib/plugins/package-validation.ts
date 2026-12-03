// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// ZIP plugin package limits (F8 section 8.2; prepare_package in
// Rust plugins.rs:44-50, 2745-2761), recorded by DA14-N04.
//
// Pure functions over an entry listing, so the same limits apply
// whichever side extracts the archive (browser or server). The
// caller supplies the entries it read from the archive header; this
// module never reads a file and never extracts anything.
//
// Limits recorded from F8 section 8.2:
// - archive at most 20 MiB; total extracted at most 50 MiB
// - at most 256 entries; path depth at most 12
// - compression ratio at most 100 (zip-bomb defense)
// - one file at most 10 MiB; no symlinks; no traversal;
//   no case-folding collision (same name twice on a
//   case-insensitive filesystem).
//
// Transport choice and extraction placement are NOT decided here:
// they are open decisions recorded in the W6 implementation record
// (needs-decision). The limits above do not depend on them.
//
// AD-1193 decided both: transport is JSON through the invoke
// router carrying the entry listing (never ZIP bytes), and the
// server validates through its mirror of this module at
// server/src/services/plugins/package-validation.ts (POST
// /api/plugins/validate-package). Keep the limits and checks in
// both files identical; a drift in either copy fails the other
// copy's spec.

import { PluginError } from '@notegen/plugin-api'

/** ZIP package limits, copied from F8 section 8.2. */
export const PLUGIN_PACKAGE_LIMITS = {
  /** Largest accepted archive, in bytes. */
  maxArchiveBytes: 20 * 1024 * 1024,
  /** Largest accepted sum of uncompressed entry sizes, in bytes. */
  maxTotalExtractedBytes: 50 * 1024 * 1024,
  /** Largest accepted number of entries in the archive. */
  maxEntries: 256,
  /** Largest accepted path depth, in segments. */
  maxDepth: 12,
  /** Largest accepted uncompressed/compressed ratio per file. */
  maxCompressionRatio: 100,
  /** Largest accepted uncompressed size of one file, in bytes. */
  maxFileBytes: 10 * 1024 * 1024,
} as const

/** One archive entry, as read from the archive header. */
export interface PluginPackageEntry {
  /** Entry path as stored in the archive (forward slashes). */
  path: string
  /** Uncompressed size in bytes (0 for directories). */
  uncompressedSize: number
  /** Compressed size in bytes (0 for directories and empty files). */
  compressedSize: number
  /** True when the entry is a directory. */
  isDirectory: boolean
  /** True when the entry is a symlink (always rejected). */
  isSymlink: boolean
}

export interface PluginPackageValidationResult {
  /** Sum of uncompressed entry sizes, in bytes. */
  totalUncompressedBytes: number
  /** Number of entries validated. */
  entryCount: number
}

function failInvalid(message: string): never {
  throw new PluginError('InvalidManifest', message)
}

function failQuota(message: string): never {
  throw new PluginError('QuotaExceeded', message)
}

/** Normalize an archive path for the checks, or fail when malformed. */
export function normalizePluginPackagePath(path: string): string {
  if (path.length === 0) failInvalid('Empty entry path in the plugin package.')
  if (path.includes('\0')) failInvalid(`NUL byte in entry path: ${path}`)
  if (path.includes('\\')) failInvalid(`Backslash in entry path: ${path}`)
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    failInvalid(`Absolute entry path: ${path}`)
  }
  const withoutPrefix = path.startsWith('./') ? path.slice(2) : path
  const withoutTrailingSlash = withoutPrefix.endsWith('/') ? withoutPrefix.slice(0, -1) : withoutPrefix
  if (withoutTrailingSlash.length === 0) {
    failInvalid(`Empty entry path after normalization: ${path}`)
  }
  const segments = withoutTrailingSlash.split('/')
  for (const segment of segments) {
    if (segment.length === 0) failInvalid(`Empty path segment in entry path: ${path}`)
    if (segment === '..') failInvalid(`Path traversal in entry path: ${path}`)
  }
  return withoutTrailingSlash
}

/**
 * Validate an archive entry listing against the F8 section 8.2
 * limits. Throws PluginError ('InvalidManifest' for structural
 * problems, 'QuotaExceeded' for size and count limits). Returns
 * the validated totals on success.
 */
export function validatePluginPackageEntries(
  entries: readonly PluginPackageEntry[],
  archiveBytes: number,
): PluginPackageValidationResult {
  if (archiveBytes > PLUGIN_PACKAGE_LIMITS.maxArchiveBytes) {
    failQuota(`Plugin package archive is ${archiveBytes} bytes, over the 20 MiB limit.`)
  }
  if (entries.length > PLUGIN_PACKAGE_LIMITS.maxEntries) {
    failQuota(`Plugin package has ${entries.length} entries, over the 256 limit.`)
  }
  const seen = new Set<string>()
  let totalUncompressedBytes = 0
  for (const entry of entries) {
    const normalized = normalizePluginPackagePath(entry.path)
    const depth = normalized.split('/').length
    if (depth > PLUGIN_PACKAGE_LIMITS.maxDepth) {
      failInvalid(`Entry path is ${depth} segments deep, over the 12 limit: ${entry.path}`)
    }
    if (entry.isSymlink) failInvalid(`Symlink entry is not allowed: ${entry.path}`)
    const folded = normalized.toLowerCase()
    if (seen.has(folded)) {
      failInvalid(`Case-folding collision in entry paths: ${entry.path}`)
    }
    seen.add(folded)
    if (entry.isDirectory) continue
    if (entry.uncompressedSize > PLUGIN_PACKAGE_LIMITS.maxFileBytes) {
      failQuota(`Entry is ${entry.uncompressedSize} bytes, over the 10 MiB per-file limit: ${entry.path}`)
    }
    if (entry.uncompressedSize > 0 && entry.compressedSize === 0) {
      failInvalid(`Entry has a non-empty uncompressed size with a zero compressed size: ${entry.path}`)
    }
    if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > PLUGIN_PACKAGE_LIMITS.maxCompressionRatio) {
      failQuota(`Entry compression ratio is over the 100 limit: ${entry.path}`)
    }
    totalUncompressedBytes += entry.uncompressedSize
  }
  if (totalUncompressedBytes > PLUGIN_PACKAGE_LIMITS.maxTotalExtractedBytes) {
    failQuota(`Plugin package extracts to ${totalUncompressedBytes} bytes, over the 50 MiB limit.`)
  }
  return { totalUncompressedBytes, entryCount: entries.length }
}
