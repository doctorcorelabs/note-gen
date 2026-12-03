// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Shared fuzzy degradation vocabulary (Fase 2, G-F2-4; AD-1115,
// desain-record-search D.3). Zero imports on purpose: the web
// search client, the desktop-era fuzzy adapter, and RAG all need
// the same reason codes and the same banner text, and none of them
// may pull the others in just for a string.
//
// Rules (D.3):
// - A runtime fuzzy failure (503, timeout, network error) is a
//   degradation, never a silent empty list. Callers return the
//   signal { results, fuzzyDegraded: true, reason } and keep the
//   keyword results they already have.
// - The combined response carries degraded: true and
//   fuzzy: { available: false, reason, message }, where message is
//   FUZZY_DEGRADED_MESSAGE below. The search UI renders that block
//   verbatim (search-dialog.tsx, sidebar-search.tsx), so this text
//   is the banner.
// - 501 fuzzy_search_unavailable is NOT a degradation: it is the
//   declared MVP state (reason 'not_in_mvp', served by the static
//   server block). It keeps its typed error and is never retried.
// - One retry only, for 503/429, honoring Retry-After when the
//   error carries it; afterwards the degradation is declared.
//   There is no automatic retry loop.

/** Runtime reason a fuzzy call degraded. Never 'not_in_mvp'. */
export type FuzzyDegradationReason =
  | 'service_unavailable'
  | 'rate_limited'
  | 'timeout'
  | 'unknown';

/** The degradation banner text (D.3, verbatim). */
export const FUZZY_DEGRADED_MESSAGE =
  'Fuzzy matching is unavailable. Showing keyword results only.';

/** Upper bound for a Retry-After wait: a fuzzy retry never sleeps longer. */
export const FUZZY_RETRY_MAX_WAIT_MS = 5000;

/** Default wait for a 503/429 retry when no Retry-After is available. */
export const FUZZY_RETRY_DEFAULT_WAIT_MS = 1000;

/** Parse a Retry-After value (seconds) into whole seconds, or null. */
export function parseRetryAfterSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.min(Math.floor(value), 300);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      return Math.min(Number(trimmed), 300);
    }
  }
  return null;
}

/**
 * Read Retry-After seconds off an error, duck-typed: ApiError
 * carries it in details.retryAfterSeconds (ApiClient reads the
 * response header); an invoke-style error may carry a top-level
 * retryAfterSeconds. Anything else yields null, and the caller
 * falls back to the default wait.
 */
export function retryAfterSecondsFromError(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const record = error as Record<string, unknown>;
  const direct = parseRetryAfterSeconds(record['retryAfterSeconds']);
  if (direct !== null) {
    return direct;
  }
  const details = record['details'];
  if (typeof details === 'object' && details !== null) {
    return parseRetryAfterSeconds(
      (details as Record<string, unknown>)['retryAfterSeconds'],
    );
  }
  return null;
}

/** Wait milliseconds for a retry, honoring Retry-After when present. */
export function fuzzyRetryDelayMs(error: unknown): number {
  const seconds = retryAfterSecondsFromError(error);
  if (seconds !== null) {
    return Math.min(seconds * 1000, FUZZY_RETRY_MAX_WAIT_MS);
  }
  return FUZZY_RETRY_DEFAULT_WAIT_MS;
}

/** Classify an HTTP status as a fuzzy degradation reason, or null. */
export function fuzzyReasonForStatus(status: unknown): FuzzyDegradationReason | null {
  if (status === 503) {
    return 'service_unavailable';
  }
  if (status === 429) {
    return 'rate_limited';
  }
  return null;
}

/** Promise sleep for the single fuzzy retry. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
