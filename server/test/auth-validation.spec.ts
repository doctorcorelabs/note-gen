// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Unit tests for the auth body helpers (server/src/auth/validation.ts).

import { describe, expect, it } from 'vitest';
import { requireBodyObject } from '../src/auth/validation.js';

describe('requireBodyObject', () => {
  it('answers invalid_json for an empty body (DA-06-14, AD-64)', () => {
    try {
      requireBodyObject(undefined);
      expect.unreachable('an empty body must throw');
    } catch (error) {
      const apiError = error as { code?: string; statusCode?: number };
      expect(apiError.code).toBe('invalid_json');
      expect(apiError.statusCode).toBe(400);
    }
  });

  it('answers validation_failed for a parsed non-object body', () => {
    for (const body of [[], 'text', 1, null]) {
      try {
        requireBodyObject(body);
        expect.unreachable('a non-object body must throw');
      } catch (error) {
        expect((error as { code?: string }).code).toBe('validation_failed');
      }
    }
  });

  it('passes a plain object through unchanged', () => {
    expect(requireBodyObject({ email: 'a@example.invalid' })).toEqual({
      email: 'a@example.invalid',
    });
  });
});
