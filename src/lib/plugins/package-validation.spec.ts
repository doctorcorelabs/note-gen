// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the ZIP plugin package limits (F8 section 8.2;
// DA14-N04).
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from 'vitest'

import {
  normalizePluginPackagePath,
  PLUGIN_PACKAGE_LIMITS,
  validatePluginPackageEntries,
  type PluginPackageEntry,
} from './package-validation'

function entry(overrides: Partial<PluginPackageEntry> & { path: string }): PluginPackageEntry {
  return {
    uncompressedSize: 100,
    compressedSize: 100,
    isDirectory: false,
    isSymlink: false,
    ...overrides,
  }
}

describe('package limits (F8 section 8.2)', () => {
  it('records the F8 limits verbatim', () => {
    expect(PLUGIN_PACKAGE_LIMITS.maxArchiveBytes).toBe(20 * 1024 * 1024)
    expect(PLUGIN_PACKAGE_LIMITS.maxTotalExtractedBytes).toBe(50 * 1024 * 1024)
    expect(PLUGIN_PACKAGE_LIMITS.maxEntries).toBe(256)
    expect(PLUGIN_PACKAGE_LIMITS.maxDepth).toBe(12)
    expect(PLUGIN_PACKAGE_LIMITS.maxCompressionRatio).toBe(100)
    expect(PLUGIN_PACKAGE_LIMITS.maxFileBytes).toBe(10 * 1024 * 1024)
  })

  it('accepts a valid listing and returns the totals', () => {
    const result = validatePluginPackageEntries(
      [
        entry({ path: 'manifest.json', uncompressedSize: 500, compressedSize: 200 }),
        entry({ path: 'index.js', uncompressedSize: 1000, compressedSize: 400 }),
        entry({ path: 'assets/', uncompressedSize: 0, compressedSize: 0, isDirectory: true }),
      ],
      1024,
    )
    expect(result).toEqual({ totalUncompressedBytes: 1500, entryCount: 3 })
  })

  it('rejects an archive over 20 MiB', () => {
    expect(() =>
      validatePluginPackageEntries([entry({ path: 'manifest.json' })], 20 * 1024 * 1024 + 1),
    ).toThrowError(/20 MiB/)
  })

  it('rejects more than 256 entries', () => {
    const entries = Array.from({ length: 257 }, (_, index) => entry({ path: `file-${index}.js` }))
    expect(() => validatePluginPackageEntries(entries, 1024)).toThrowError(/256/)
  })

  it('rejects a total extracted size over 50 MiB', () => {
    const entries = Array.from({ length: 6 }, (_, index) =>
      entry({ path: `file-${index}.js`, uncompressedSize: 10 * 1024 * 1024, compressedSize: 10 * 1024 * 1024 }),
    )
    expect(() => validatePluginPackageEntries(entries, 1024)).toThrowError(/50 MiB/)
  })

  it('rejects one file over 10 MiB', () => {
    expect(() =>
      validatePluginPackageEntries(
        [entry({ path: 'big.js', uncompressedSize: 10 * 1024 * 1024 + 1, compressedSize: 10 * 1024 * 1024 + 1 })],
        1024,
      ),
    ).toThrowError(/10 MiB/)
  })

  it('rejects a compression ratio over 100 (zip bomb)', () => {
    expect(() =>
      validatePluginPackageEntries(
        [entry({ path: 'bomb.js', uncompressedSize: 10100, compressedSize: 100 })],
        1024,
      ),
    ).toThrowError(/100/)
  })

  it('rejects a non-empty file with a zero compressed size', () => {
    expect(() =>
      validatePluginPackageEntries(
        [entry({ path: 'odd.js', uncompressedSize: 10, compressedSize: 0 })],
        1024,
      ),
    ).toThrowError(/zero compressed size/)
  })

  it('rejects symlinks', () => {
    expect(() =>
      validatePluginPackageEntries([entry({ path: 'link.js', isSymlink: true })], 1024),
    ).toThrowError(/Symlink/)
  })

  it('rejects a case-folding collision', () => {
    expect(() =>
      validatePluginPackageEntries(
        [entry({ path: 'Manifest.json' }), entry({ path: 'manifest.json' })],
        1024,
      ),
    ).toThrowError(/Case-folding collision/)
  })

  it('rejects a path deeper than 12 segments', () => {
    const deep = Array.from({ length: 13 }, (_, index) => `dir-${index}`).join('/')
    expect(() => validatePluginPackageEntries([entry({ path: deep })], 1024)).toThrowError(/12/)
  })
})

describe('normalizePluginPackagePath', () => {
  it('keeps a plain relative path', () => {
    expect(normalizePluginPackagePath('assets/icon.png')).toBe('assets/icon.png')
  })

  it('strips a leading ./ and a trailing slash', () => {
    expect(normalizePluginPackagePath('./manifest.json')).toBe('manifest.json')
    expect(normalizePluginPackagePath('assets/')).toBe('assets')
  })

  it('rejects traversal, absolute paths, backslashes, and empty segments', () => {
    expect(() => normalizePluginPackagePath('../escape.js')).toThrowError(/traversal/)
    expect(() => normalizePluginPackagePath('a/../../escape.js')).toThrowError(/traversal/)
    expect(() => normalizePluginPackagePath('/etc/passwd')).toThrowError(/Absolute/)
    expect(() => normalizePluginPackagePath('C:/evil.js')).toThrowError(/Absolute/)
    expect(() => normalizePluginPackagePath('a\\b.js')).toThrowError(/Backslash/)
    expect(() => normalizePluginPackagePath('a//b.js')).toThrowError(/Empty path segment/)
    expect(() => normalizePluginPackagePath('')).toThrowError(/Empty entry path/)
  })
})
