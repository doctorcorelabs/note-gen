// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Shared Idempotency-Key parser (kontrak-api-kanonis.md section
// 1.6; DA-05-07). The header is parsed in four places that used to
// disagree: workspace write/move routes, the settings validator, and
// the transactions validator. All four now call this one function,
// so one header value behaves the same on every endpoint.
//
// Canonical behavior (the strict branch of the DA-05-07
// recommendation, recorded here so the coordinator can overturn it
// with one decision): the value is trimmed; a missing header means
// no key (null); a header that is empty after trimming is a client
// mistake and answers 400, as is a duplicated header or a key longer
// than 128 characters. The single issue text for all three failures
// is the one the write/move routes already used. The trimmed key is
// what is stored and replayed, so "  abc  " and "abc" are the same
// key on every endpoint.
// Carve-out (merge G-F2-7): parseCreateBody (services/records/
// validation.ts) treats an empty/whitespace-only header as absent
// WITHOUT calling this parser, preserving the older DA-04-F04
// contract its test pins. Every call site that does call this
// parser uses this strict branch unchanged.

import { ApiError } from '../plugins/envelope.js';

export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

export function parseIdempotencyKey(header: string | string[] | undefined): string | null {
  if (header === undefined) {
    return null;
  }
  if (Array.isArray(header)) {
    throw ApiError.validation('Request validation failed.', {
      fields: [{ field: 'Idempotency-Key', issue: 'must appear once' }],
    });
  }
  const key = header.trim();
  if (key === '' || key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw ApiError.validation('Request validation failed.', {
      fields: [{ field: 'Idempotency-Key', issue: 'must be 1 to 128 characters' }],
    });
  }
  return key;
}
