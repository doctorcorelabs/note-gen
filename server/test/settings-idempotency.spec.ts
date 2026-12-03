// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// DA-20-12: the idempotency request hash must be HMAC-SHA256 keyed
// by AUTH_SECRET when a key is supplied, so a stored idempotency row
// cannot be reversed into a low-entropy secret value. Without a key
// the legacy unkeyed SHA-256 hash applies.

import { describe, expect, it } from 'vitest';
import {
  idempotencyRequestHash,
  sha256Hex,
  stableStringify,
} from '../src/services/settings/validation.js';

const METHOD = 'PUT';
const PATH = '/api/settings/secrets/ai-providers';
const BODY = { settings: { apiKey: 'sk-test-low-entropy' } };

describe('idempotencyRequestHash (DA-20-12)', () => {
  it('is deterministic for the same input and key', () => {
    expect(idempotencyRequestHash(METHOD, PATH, BODY, 'key-one')).toBe(
      idempotencyRequestHash(METHOD, PATH, BODY, 'key-one'),
    );
  });

  it('changes when the body changes', () => {
    expect(idempotencyRequestHash(METHOD, PATH, { settings: { apiKey: 'other' } }, 'key-one')).not.toBe(
      idempotencyRequestHash(METHOD, PATH, BODY, 'key-one'),
    );
  });

  it('changes when the key changes', () => {
    expect(idempotencyRequestHash(METHOD, PATH, BODY, 'key-two')).not.toBe(
      idempotencyRequestHash(METHOD, PATH, BODY, 'key-one'),
    );
  });

  it('differs from the legacy unkeyed hash for the same input', () => {
    const keyed = idempotencyRequestHash(METHOD, PATH, BODY, 'key-one');
    const legacy = idempotencyRequestHash(METHOD, PATH, BODY);
    expect(keyed).not.toBe(legacy);
    expect(legacy).toBe(sha256Hex(stableStringify({ body: BODY, method: METHOD, path: PATH })));
  });

  it('falls back to the legacy hash for an empty key', () => {
    expect(idempotencyRequestHash(METHOD, PATH, BODY, '')).toBe(
      idempotencyRequestHash(METHOD, PATH, BODY),
    );
  });

  it('is insensitive to body key order, keyed and unkeyed', () => {
    const reordered = { settings: { apiKey: 'sk-test-low-entropy' } };
    expect(idempotencyRequestHash(METHOD, PATH, reordered, 'key-one')).toBe(
      idempotencyRequestHash(METHOD, PATH, BODY, 'key-one'),
    );
    expect(idempotencyRequestHash(METHOD, PATH, reordered)).toBe(
      idempotencyRequestHash(METHOD, PATH, BODY),
    );
  });
});
