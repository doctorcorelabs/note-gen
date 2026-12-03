// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Tests for the shared Idempotency-Key parser (lib/idempotency.ts,
// DA-05-07): one header value behaves the same on every endpoint.
// The strict branch is pinned: a missing header means no key, a
// header that is empty after trimming is a 400, and the single issue
// text is 'must be 1 to 128 characters' for every failure shape.

import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/plugins/envelope.js';
import { IDEMPOTENCY_KEY_MAX_LENGTH, parseIdempotencyKey } from '../src/lib/idempotency.js';

describe('parseIdempotencyKey', () => {
  it('returns null when no key is sent', () => {
    expect(parseIdempotencyKey(undefined)).toBeNull();
  });

  it('returns the trimmed key, so padded and bare keys are the same key', () => {
    expect(parseIdempotencyKey('key-abc')).toBe('key-abc');
    expect(parseIdempotencyKey('  key-abc  ')).toBe('key-abc');
    expect(parseIdempotencyKey('k'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH))).toBe(
      'k'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH),
    );
  });

  it('rejects an empty or whitespace-only key with 400 validation_failed', () => {
    for (const header of ['', '   ']) {
      try {
        parseIdempotencyKey(header);
        expect.unreachable('expected a validation error');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.statusCode).toBe(400);
        expect(apiError.code).toBe('validation_failed');
        expect(apiError.details).toEqual({
          fields: [{ field: 'Idempotency-Key', issue: 'must be 1 to 128 characters' }],
        });
      }
    }
  });

  it('rejects a duplicated header with the same single issue text', () => {
    try {
      parseIdempotencyKey(['a', 'b']);
      expect.unreachable('expected a validation error');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).details).toEqual({
        fields: [{ field: 'Idempotency-Key', issue: 'must appear once' }],
      });
    }
  });

  it('rejects an over-long key with the same single issue text', () => {
    try {
      parseIdempotencyKey('k'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH + 1));
      expect.unreachable('expected a validation error');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).details).toEqual({
        fields: [{ field: 'Idempotency-Key', issue: 'must be 1 to 128 characters' }],
      });
    }
  });
});
