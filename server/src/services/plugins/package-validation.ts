// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Server-side ZIP plugin package validation (AD-1193, DA-14-N04).
//
// This module is the server mirror of src/lib/plugins/package-validation.ts
// (W6-A, F8 section 8.2; prepare_package in Rust plugins.rs:44-50,
// 2745-2761). The two copies must stay identical in limits and checks:
// the web copy validates locally where it is useful, this copy is the
// one the POST /api/plugins/validate-package endpoint trusts. The
// server package cannot import the web copy (separate package, no
// shared lib, server tsconfig rootDir is server/src), so the logic
// lives here in full instead of as a stub. If a limit changes, change
// both files and both specs in the same commit.
//
// Transport (AD-1193 D-1): JSON through the invoke router, carrying
// the entry listing, never ZIP bytes. The browser extracts (AD-1166
// D-2) and sends exactly { entries, archiveBytes }; this module
// consumes exactly that input. Multipart upload of a raw ZIP is
// rejected by design: the server would have to extract again
// (against D-2) and would need a ZIP library.
//
// Trust boundary (AD-1193 section 3): the server validates the
// listing as sent. It cannot verify the listing matches the real
// ZIP bytes, because the bytes never leave the browser. That is a
// consequence of D-2, not a new hole.
//
// Wire mapping (AD-1193 D-3): success returns the validated totals
// { totalUncompressedBytes, entryCount } in the standard envelope.
// Failure is the module error kind, mapped to the wire catalog:
// InvalidManifest (structural problems) becomes 400
// validation_failed, QuotaExceeded (size and count limits) becomes
// 413 payload_too_large. Both carry details.pluginError with the
// PluginError code, so the caller can tell the kinds apart. The
// module message is never sent on the wire: it names entry paths,
// which are caller-supplied values, and envelope errors must use
// fixed generic messages only.

import { ApiError } from '../../plugins/envelope.js';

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
} as const;

/** One archive entry, as read from the archive header. */
export interface PluginPackageEntry {
  /** Entry path as stored in the archive (forward slashes). */
  path: string;
  /** Uncompressed size in bytes (0 for directories). */
  uncompressedSize: number;
  /** Compressed size in bytes (0 for directories and empty files). */
  compressedSize: number;
  /** True when the entry is a directory. */
  isDirectory: boolean;
  /** True when the entry is a symlink (always rejected). */
  isSymlink: boolean;
}

export interface PluginPackageValidationResult {
  /** Sum of uncompressed entry sizes, in bytes. */
  totalUncompressedBytes: number;
  /** Number of entries validated. */
  entryCount: number;
}

/** The two PluginError kinds this module reports, as wire detail. */
export type PluginPackageErrorKind = 'InvalidManifest' | 'QuotaExceeded';

function failInvalid(_detail: string): never {
  // _detail names the failing check for readers; it is never sent
  // on the wire because it can name caller-supplied entry paths,
  // and envelope errors must use fixed generic messages only.
  throw new ApiError(400, 'validation_failed', 'The plugin package listing is not valid.', {
    details: { pluginError: 'InvalidManifest' satisfies PluginPackageErrorKind },
  });
}

function failQuota(_detail: string): never {
  // See failInvalid: the detail stays out of the wire body.
  throw new ApiError(413, 'payload_too_large', 'The plugin package exceeds its size or count limit.', {
    details: { pluginError: 'QuotaExceeded' satisfies PluginPackageErrorKind },
  });
}

/** Normalize an archive path for the checks, or fail when malformed. */
export function normalizePluginPackagePath(path: string): string {
  if (path.length === 0) failInvalid('Empty entry path in the plugin package.');
  if (path.includes('\0')) failInvalid(`NUL byte in entry path: ${path}`);
  if (path.includes('\\')) failInvalid(`Backslash in entry path: ${path}`);
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    failInvalid(`Absolute entry path: ${path}`);
  }
  const withoutPrefix = path.startsWith('./') ? path.slice(2) : path;
  const withoutTrailingSlash = withoutPrefix.endsWith('/') ? withoutPrefix.slice(0, -1) : withoutPrefix;
  if (withoutTrailingSlash.length === 0) {
    failInvalid(`Empty entry path after normalization: ${path}`);
  }
  const segments = withoutTrailingSlash.split('/');
  for (const segment of segments) {
    if (segment.length === 0) failInvalid(`Empty path segment in entry path: ${path}`);
    if (segment === '..') failInvalid(`Path traversal in entry path: ${path}`);
  }
  return withoutTrailingSlash;
}

/**
 * Validate an archive entry listing against the F8 section 8.2
 * limits. Throws ApiError (400 validation_failed with
 * details.pluginError 'InvalidManifest' for structural problems,
 * 413 payload_too_large with details.pluginError 'QuotaExceeded'
 * for size and count limits). Returns the validated totals on
 * success.
 */
export function validatePluginPackageEntries(
  entries: readonly PluginPackageEntry[],
  archiveBytes: number,
): PluginPackageValidationResult {
  if (archiveBytes > PLUGIN_PACKAGE_LIMITS.maxArchiveBytes) {
    failQuota(`Plugin package archive is ${archiveBytes} bytes, over the 20 MiB limit.`);
  }
  if (entries.length > PLUGIN_PACKAGE_LIMITS.maxEntries) {
    failQuota(`Plugin package has ${entries.length} entries, over the 256 limit.`);
  }
  const seen = new Set<string>();
  let totalUncompressedBytes = 0;
  for (const entry of entries) {
    const normalized = normalizePluginPackagePath(entry.path);
    const depth = normalized.split('/').length;
    if (depth > PLUGIN_PACKAGE_LIMITS.maxDepth) {
      failInvalid(`Entry path is ${depth} segments deep, over the 12 limit: ${entry.path}`);
    }
    if (entry.isSymlink) failInvalid(`Symlink entry is not allowed: ${entry.path}`);
    const folded = normalized.toLowerCase();
    if (seen.has(folded)) {
      failInvalid(`Case-folding collision in entry paths: ${entry.path}`);
    }
    seen.add(folded);
    if (entry.isDirectory) continue;
    if (entry.uncompressedSize > PLUGIN_PACKAGE_LIMITS.maxFileBytes) {
      failQuota(`Entry is ${entry.uncompressedSize} bytes, over the 10 MiB per-file limit: ${entry.path}`);
    }
    if (entry.uncompressedSize > 0 && entry.compressedSize === 0) {
      failInvalid(`Entry has a non-empty uncompressed size with a zero compressed size: ${entry.path}`);
    }
    if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > PLUGIN_PACKAGE_LIMITS.maxCompressionRatio) {
      failQuota(`Entry compression ratio is over the 100 limit: ${entry.path}`);
    }
    totalUncompressedBytes += entry.uncompressedSize;
  }
  if (totalUncompressedBytes > PLUGIN_PACKAGE_LIMITS.maxTotalExtractedBytes) {
    failQuota(`Plugin package extracts to ${totalUncompressedBytes} bytes, over the 50 MiB limit.`);
  }
  return { totalUncompressedBytes, entryCount: entries.length };
}

export interface ValidatePluginPackageBody {
  entries: PluginPackageEntry[];
  archiveBytes: number;
}

const BODY_FIELDS = new Set(['entries', 'archiveBytes']);
const ENTRY_FIELDS = new Set(['path', 'uncompressedSize', 'compressedSize', 'isDirectory', 'isSymlink']);

function bodyValidationError(field: string): never {
  throw ApiError.validation('Request validation failed.', { field });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Parse the POST /api/plugins/validate-package body (AD-1193 D-3):
 * exactly { entries: PluginPackageEntry[], archiveBytes: number },
 * each entry exactly { path: string, uncompressedSize: number,
 * compressedSize: number, isDirectory: boolean, isSymlink: boolean }
 * (the interface in the web copy of this module). archiveBytes is a
 * required number: the module needs it for the 20 MiB archive
 * limit. Sizes are non-negative integers (byte counts). Unknown
 * fields are rejected (kontrak K-09). The 256-entry cap is enforced
 * by validatePluginPackageEntries itself, not here. Throws
 * ApiError.validation with details.field naming the rejected field.
 */
export function parseValidatePackageBody(body: unknown): ValidatePluginPackageBody {
  if (!isRecord(body)) {
    bodyValidationError('body');
  }
  for (const key of Object.keys(body)) {
    if (!BODY_FIELDS.has(key)) {
      bodyValidationError(key);
    }
  }
  const rawEntries = body['entries'];
  if (!Array.isArray(rawEntries)) {
    bodyValidationError('entries');
  }
  const rawArchiveBytes = body['archiveBytes'];
  if (!isNonNegativeInteger(rawArchiveBytes)) {
    bodyValidationError('archiveBytes');
  }
  const entries: PluginPackageEntry[] = [];
  for (let index = 0; index < rawEntries.length; index += 1) {
    const rawEntry: unknown = rawEntries[index];
    const field = (key: string): string => `entries[${index}].${key}`;
    if (!isRecord(rawEntry)) {
      bodyValidationError(`entries[${index}]`);
    }
    for (const key of Object.keys(rawEntry)) {
      if (!ENTRY_FIELDS.has(key)) {
        bodyValidationError(field(key));
      }
    }
    if (typeof rawEntry['path'] !== 'string') {
      bodyValidationError(field('path'));
    }
    if (!isNonNegativeInteger(rawEntry['uncompressedSize'])) {
      bodyValidationError(field('uncompressedSize'));
    }
    if (!isNonNegativeInteger(rawEntry['compressedSize'])) {
      bodyValidationError(field('compressedSize'));
    }
    if (typeof rawEntry['isDirectory'] !== 'boolean') {
      bodyValidationError(field('isDirectory'));
    }
    if (typeof rawEntry['isSymlink'] !== 'boolean') {
      bodyValidationError(field('isSymlink'));
    }
    entries.push({
      path: rawEntry['path'] as string,
      uncompressedSize: rawEntry['uncompressedSize'] as number,
      compressedSize: rawEntry['compressedSize'] as number,
      isDirectory: rawEntry['isDirectory'] as boolean,
      isSymlink: rawEntry['isSymlink'] as boolean,
    });
  }
  return { entries, archiveBytes: rawArchiveBytes };
}
