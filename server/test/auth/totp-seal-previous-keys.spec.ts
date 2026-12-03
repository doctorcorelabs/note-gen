// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Tests for the previous-key TOTP unseal trial (DA-02-K02,
// UTANG-SEC2C-1 step 0): a credential sealed under a retired
// ENCRYPTION_KEY still verifies when that key is listed in
// ENCRYPTION_PREVIOUS_KEYS, and never verifies without it. The
// trial changes no seal format and no key derivation.

import { describe, expect, it } from 'vitest';
import { parsePreviousEncryptionKeys } from '../../src/auth/context.js';
import {
  TOTP_SEAL_KEY_VERSION,
  deriveSealKey,
  deriveTotpSealKeys,
  sealTotpSecret,
  unsealTotpSecretWithKeys,
} from '../../src/auth/totp-seal.js';

const CURRENT_KEY = '0123456789abcdef'.repeat(4);
const OLD_KEY = 'fedcba9876543210'.repeat(4);
const OLDER_KEY = '0011223344556677'.repeat(4);
const SECRET = 'JBSWY3DPEHPK3PXP';

describe('unsealTotpSecretWithKeys', () => {
  it('opens a seal made under the retired key when that key is tried', () => {
    const sealed = sealTotpSecret(SECRET, deriveSealKey(OLD_KEY) as Buffer);
    expect(unsealTotpSecretWithKeys(sealed, [deriveSealKey(CURRENT_KEY) as Buffer], 1)).toBeNull();
    expect(
      unsealTotpSecretWithKeys(
        sealed,
        deriveTotpSealKeys(CURRENT_KEY, [OLD_KEY]),
        1,
      ),
    ).toBe(SECRET);
  });

  it('tries previous keys in configured order', () => {
    const sealed = sealTotpSecret(SECRET, deriveSealKey(OLDER_KEY) as Buffer);
    expect(
      unsealTotpSecretWithKeys(
        sealed,
        deriveTotpSealKeys(CURRENT_KEY, [OLD_KEY, OLDER_KEY]),
        1,
      ),
    ).toBe(SECRET);
    expect(
      unsealTotpSecretWithKeys(
        sealed,
        deriveTotpSealKeys(CURRENT_KEY, [OLD_KEY]),
        1,
      ),
    ).toBeNull();
  });

  it('never opens a seal with another key version', () => {
    const sealed = sealTotpSecret(SECRET, deriveSealKey(OLD_KEY) as Buffer);
    expect(
      unsealTotpSecretWithKeys(sealed, deriveTotpSealKeys(CURRENT_KEY, [OLD_KEY]), 2),
    ).toBeNull();
    expect(
      unsealTotpSecretWithKeys(sealed, deriveTotpSealKeys(CURRENT_KEY, [OLD_KEY]), TOTP_SEAL_KEY_VERSION),
    ).toBe(SECRET);
  });

  it('returns null with no keys to try', () => {
    const sealed = sealTotpSecret(SECRET, deriveSealKey(CURRENT_KEY) as Buffer);
    expect(unsealTotpSecretWithKeys(sealed, [], 1)).toBeNull();
  });
});

describe('parsePreviousEncryptionKeys', () => {
  it('keeps key values in listed order', () => {
    expect(parsePreviousEncryptionKeys('1=aaa,2=bbb')).toEqual(['aaa', 'bbb']);
  });

  it('returns an empty list when unconfigured', () => {
    expect(parsePreviousEncryptionKeys(undefined)).toEqual([]);
    expect(parsePreviousEncryptionKeys('')).toEqual([]);
    expect(parsePreviousEncryptionKeys('  ')).toEqual([]);
  });

  it('throws on a malformed entry instead of silently trialing zero keys', () => {
    expect(() => parsePreviousEncryptionKeys('no-equals-sign')).toThrow(/version=key form/);
    expect(() => parsePreviousEncryptionKeys('1=')).toThrow(/version=key form/);
    expect(() => parsePreviousEncryptionKeys('=abc')).toThrow(/version=key form/);
  });
});
