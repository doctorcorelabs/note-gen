// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Unit tests for the server-side ZIP plugin package validation
// (AD-1193, DA-14-N04; F8 section 8.2). Pins the limits, the
// wire error mapping (InvalidManifest -> 400 validation_failed,
// QuotaExceeded -> 413 payload_too_large, both with
// details.pluginError), and the exact body shape the endpoint
// accepts. The limits here must match src/lib/plugins/
// package-validation.ts; a drift in either copy fails the other
// copy's spec.

import { describe, expect, it } from 'vitest';

import { ApiError } from '../src/plugins/envelope.js';
import {
  normalizePluginPackagePath,
  parseValidatePackageBody,
  PLUGIN_PACKAGE_LIMITS,
  validatePluginPackageEntries,
  type PluginPackageEntry,
} from '../src/services/plugins/package-validation.js';

function entry(overrides: Partial<PluginPackageEntry> & { path: string }): PluginPackageEntry {
  return {
    uncompressedSize: 100,
    compressedSize: 100,
    isDirectory: false,
    isSymlink: false,
    ...overrides,
  };
}

function pluginErrorOf(thrown: unknown): string | undefined {
  expect(thrown).toBeInstanceOf(ApiError);
  const error = thrown as ApiError;
  return typeof error.details['pluginError'] === 'string'
    ? (error.details['pluginError'] as string)
    : undefined;
}

describe('package limits (F8 section 8.2, server mirror)', () => {
  it('records the F8 limits verbatim', () => {
    expect(PLUGIN_PACKAGE_LIMITS.maxArchiveBytes).toBe(20 * 1024 * 1024);
    expect(PLUGIN_PACKAGE_LIMITS.maxTotalExtractedBytes).toBe(50 * 1024 * 1024);
    expect(PLUGIN_PACKAGE_LIMITS.maxEntries).toBe(256);
    expect(PLUGIN_PACKAGE_LIMITS.maxDepth).toBe(12);
    expect(PLUGIN_PACKAGE_LIMITS.maxCompressionRatio).toBe(100);
    expect(PLUGIN_PACKAGE_LIMITS.maxFileBytes).toBe(10 * 1024 * 1024);
  });

  it('accepts a valid listing and returns the totals', () => {
    const result = validatePluginPackageEntries(
      [
        entry({ path: 'manifest.json', uncompressedSize: 500, compressedSize: 200 }),
        entry({ path: 'index.js', uncompressedSize: 1000, compressedSize: 400 }),
        entry({ path: 'assets/', uncompressedSize: 0, compressedSize: 0, isDirectory: true }),
      ],
      1024,
    );
    expect(result).toEqual({ totalUncompressedBytes: 1500, entryCount: 3 });
  });

  it('maps an archive over 20 MiB to QuotaExceeded 413', () => {
    let thrown: unknown;
    try {
      validatePluginPackageEntries([entry({ path: 'manifest.json' })], 20 * 1024 * 1024 + 1);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).statusCode).toBe(413);
    expect((thrown as ApiError).code).toBe('payload_too_large');
    expect(pluginErrorOf(thrown)).toBe('QuotaExceeded');
  });

  it('maps more than 256 entries to QuotaExceeded 413', () => {
    const entries = Array.from({ length: 257 }, (_, index) => entry({ path: `file-${index}.js` }));
    let thrown: unknown;
    try {
      validatePluginPackageEntries(entries, 1024);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).statusCode).toBe(413);
    expect(pluginErrorOf(thrown)).toBe('QuotaExceeded');
  });

  it('maps a total extracted size over 50 MiB to QuotaExceeded 413', () => {
    const entries = Array.from({ length: 6 }, (_, index) =>
      entry({ path: `file-${index}.js`, uncompressedSize: 10 * 1024 * 1024, compressedSize: 10 * 1024 * 1024 }),
    );
    let thrown: unknown;
    try {
      validatePluginPackageEntries(entries, 1024);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).statusCode).toBe(413);
    expect(pluginErrorOf(thrown)).toBe('QuotaExceeded');
  });

  it('maps one file over 10 MiB to QuotaExceeded 413', () => {
    let thrown: unknown;
    try {
      validatePluginPackageEntries(
        [entry({ path: 'big.js', uncompressedSize: 10 * 1024 * 1024 + 1, compressedSize: 10 * 1024 * 1024 + 1 })],
        1024,
      );
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).statusCode).toBe(413);
    expect(pluginErrorOf(thrown)).toBe('QuotaExceeded');
  });

  it('maps a compression ratio over 100 to QuotaExceeded 413', () => {
    let thrown: unknown;
    try {
      validatePluginPackageEntries(
        [entry({ path: 'bomb.js', uncompressedSize: 10100, compressedSize: 100 })],
        1024,
      );
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).statusCode).toBe(413);
    expect(pluginErrorOf(thrown)).toBe('QuotaExceeded');
  });

  it('maps symlinks to InvalidManifest 400', () => {
    let thrown: unknown;
    try {
      validatePluginPackageEntries([entry({ path: 'link.js', isSymlink: true })], 1024);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).statusCode).toBe(400);
    expect((thrown as ApiError).code).toBe('validation_failed');
    expect(pluginErrorOf(thrown)).toBe('InvalidManifest');
  });

  it('maps a case-folding collision to InvalidManifest 400', () => {
    let thrown: unknown;
    try {
      validatePluginPackageEntries(
        [entry({ path: 'Manifest.json' }), entry({ path: 'manifest.json' })],
        1024,
      );
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).statusCode).toBe(400);
    expect(pluginErrorOf(thrown)).toBe('InvalidManifest');
  });

  it('maps a path deeper than 12 segments to InvalidManifest 400', () => {
    const deep = Array.from({ length: 13 }, (_, index) => `dir-${index}`).join('/');
    let thrown: unknown;
    try {
      validatePluginPackageEntries([entry({ path: deep })], 1024);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).statusCode).toBe(400);
    expect(pluginErrorOf(thrown)).toBe('InvalidManifest');
  });

  it('maps traversal to InvalidManifest 400', () => {
    let thrown: unknown;
    try {
      validatePluginPackageEntries([entry({ path: '../escape.js' })], 1024);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).statusCode).toBe(400);
    expect(pluginErrorOf(thrown)).toBe('InvalidManifest');
  });

  it('never leaks an entry path into the wire message', () => {
    let thrown: unknown;
    try {
      validatePluginPackageEntries([entry({ path: 'secret-name.js', isSymlink: true })], 1024);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).message).not.toContain('secret-name.js');
  });
});

describe('normalizePluginPackagePath (server mirror)', () => {
  it('keeps a plain relative path', () => {
    expect(normalizePluginPackagePath('assets/icon.png')).toBe('assets/icon.png');
  });

  it('strips a leading ./ and a trailing slash', () => {
    expect(normalizePluginPackagePath('./manifest.json')).toBe('manifest.json');
    expect(normalizePluginPackagePath('assets/')).toBe('assets');
  });

  it('rejects traversal, absolute paths, backslashes, and empty segments', () => {
    expect(() => normalizePluginPackagePath('../escape.js')).toThrow(ApiError);
    expect(() => normalizePluginPackagePath('/etc/passwd')).toThrow(ApiError);
    expect(() => normalizePluginPackagePath('a\\b.js')).toThrow(ApiError);
    expect(() => normalizePluginPackagePath('a//b.js')).toThrow(ApiError);
    expect(() => normalizePluginPackagePath('')).toThrow(ApiError);
  });
});

describe('parseValidatePackageBody (AD-1193 D-3)', () => {
  it('accepts the exact body shape', () => {
    expect(
      parseValidatePackageBody({
        entries: [entry({ path: 'manifest.json' })],
        archiveBytes: 1024,
      }),
    ).toEqual({
      entries: [entry({ path: 'manifest.json' })],
      archiveBytes: 1024,
    });
  });

  it('accepts an empty entry listing', () => {
    expect(parseValidatePackageBody({ entries: [], archiveBytes: 0 })).toEqual({
      entries: [],
      archiveBytes: 0,
    });
  });

  it('rejects a non-object body', () => {
    expect(() => parseValidatePackageBody(null)).toThrow(ApiError);
    expect(() => parseValidatePackageBody([1, 2])).toThrow(ApiError);
    expect(() => parseValidatePackageBody('entries')).toThrow(ApiError);
  });

  it('rejects unknown top-level fields', () => {
    expect(() =>
      parseValidatePackageBody({ entries: [], archiveBytes: 0, zipBytes: 0 }),
    ).toThrow(ApiError);
  });

  it('rejects a missing or mistyped entries field', () => {
    expect(() => parseValidatePackageBody({ archiveBytes: 0 })).toThrow(ApiError);
    expect(() => parseValidatePackageBody({ entries: 'manifest.json', archiveBytes: 0 })).toThrow(ApiError);
  });

  it('rejects a missing, fractional, or negative archiveBytes', () => {
    expect(() => parseValidatePackageBody({ entries: [] })).toThrow(ApiError);
    expect(() => parseValidatePackageBody({ entries: [], archiveBytes: '1024' })).toThrow(ApiError);
    expect(() => parseValidatePackageBody({ entries: [], archiveBytes: 10.5 })).toThrow(ApiError);
    expect(() => parseValidatePackageBody({ entries: [], archiveBytes: -1 })).toThrow(ApiError);
  });

  it('rejects an entry with a missing or mistyped field', () => {
    const base = entry({ path: 'manifest.json' });
    expect(() =>
      parseValidatePackageBody({
        entries: [{ ...base, path: 7 }],
        archiveBytes: 0,
      }),
    ).toThrow(ApiError);
    expect(() =>
      parseValidatePackageBody({
        entries: [{ ...base, uncompressedSize: -5 }],
        archiveBytes: 0,
      }),
    ).toThrow(ApiError);
    expect(() =>
      parseValidatePackageBody({
        entries: [{ ...base, isDirectory: 'no' }],
        archiveBytes: 0,
      }),
    ).toThrow(ApiError);
    expect(() =>
      parseValidatePackageBody({
        entries: [{ path: 'manifest.json' }],
        archiveBytes: 0,
      }),
    ).toThrow(ApiError);
  });

  it('rejects unknown entry fields and names the rejected field', () => {
    let thrown: unknown;
    try {
      parseValidatePackageBody({
        entries: [{ ...entry({ path: 'manifest.json' }), mode: 0o644 }],
        archiveBytes: 0,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).statusCode).toBe(400);
    expect((thrown as ApiError).details['field']).toBe('entries[0].mode');
  });

  it('names the top-level rejected field', () => {
    let thrown: unknown;
    try {
      parseValidatePackageBody({ entries: [], archiveBytes: 'x' });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ApiError).details['field']).toBe('archiveBytes');
  });
});
