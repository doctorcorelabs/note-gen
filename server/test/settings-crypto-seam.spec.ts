// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// DA-20-17: secret-field detection and stripping must work at every
// depth of a provider entry, not only the top level and the models
// array. A secret field nested inside models[].config (or deeper)
// must be detected by providerEntryHasSecretFields and removed by
// toProviderMetadata.

import { describe, expect, it } from 'vitest';
import {
  providerEntryHasSecretFields,
  toProviderMetadata,
} from '../src/services/settings/crypto-seam.js';

describe('providerEntryHasSecretFields (DA-20-17)', () => {
  it('detects a top-level secret field', () => {
    expect(providerEntryHasSecretFields({ label: 'x', apiKey: 'k' })).toBe(true);
  });

  it('detects a secret field one level inside models', () => {
    expect(providerEntryHasSecretFields({ models: [{ id: 'm1', apiKey: 'k' }] })).toBe(true);
  });

  it('detects a secret field nested two levels deep inside models[].config', () => {
    expect(
      providerEntryHasSecretFields({ models: [{ id: 'm1', config: { apiKey: 'k' } }] }),
    ).toBe(true);
  });

  it('detects a secret field nested inside a plain object', () => {
    expect(providerEntryHasSecretFields({ extra: { nested: { customHeaders: {} } } })).toBe(true);
  });

  it('returns false when no secret field exists at any depth', () => {
    expect(
      providerEntryHasSecretFields({ label: 'x', models: [{ id: 'm1', config: { temp: 1 } }] }),
    ).toBe(false);
  });

  it('returns false for non-objects', () => {
    expect(providerEntryHasSecretFields(null)).toBe(false);
    expect(providerEntryHasSecretFields('apiKey')).toBe(false);
    expect(providerEntryHasSecretFields(42)).toBe(false);
  });
});

describe('toProviderMetadata (DA-20-17)', () => {
  it('strips a secret field nested inside models[].config', () => {
    const out = toProviderMetadata({
      label: 'x',
      models: [{ id: 'm1', config: { apiKey: 'k', temp: 1 } }],
    });
    expect(out).toEqual({ label: 'x', models: [{ id: 'm1', config: { temp: 1 } }] });
  });

  it('strips a secret field at the top level and in nested objects', () => {
    const out = toProviderMetadata({
      label: 'x',
      apiKey: 'k',
      extra: { webSearchApiKey: 'w', keep: true },
    });
    expect(out).toEqual({ label: 'x', extra: { keep: true } });
  });

  it('still drops hasApiKey and updatedAt only at the top level', () => {
    const out = toProviderMetadata({
      label: 'x',
      hasApiKey: true,
      updatedAt: 123,
      nested: { hasApiKey: true, updatedAt: 456 },
    });
    expect(out).toEqual({ label: 'x', nested: { hasApiKey: true, updatedAt: 456 } });
  });

  it('leaves clean entries unchanged', () => {
    const out = toProviderMetadata({ label: 'x', models: [{ id: 'm1' }] });
    expect(out).toEqual({ label: 'x', models: [{ id: 'm1' }] });
  });
});
