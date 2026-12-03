// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Tests for the Fase 1 server configuration (desain-auth.md sections
// 2.1, 4.2, 7.2, 7.6, 13). Fase 0 config behavior (PORT, HOST, timeouts,
// DATABASE_URL and WORKSPACE_ROOT without silent defaults) is covered
// in health.spec.ts and is not repeated here, except where a Fase 1
// rule changes the outcome.
//
// Two rules pin the whole file: secret VALUES are never stored in the
// returned config and never appear in warnings, and fail-closed
// misconfigurations throw instead of starting with a silent fallback.
//
// File name note: the root .gitignore ignores "*.test.*", which would
// silently drop a file named config.test.ts from git. This file uses
// the .spec.ts suffix instead, which Vitest also picks up by default.

import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const LONG_SECRET = 'a'.repeat(40);
const SHORT_SECRET = 'too-short';

describe('registration mode', () => {
  it('defaults to closed', () => {
    expect(loadConfig({}).registrationMode).toBe('closed');
  });

  it('accepts closed only: invitation and open refuse boot (single-account decision)', () => {
    expect(loadConfig({ REGISTRATION_MODE: 'closed' }).registrationMode).toBe('closed');
    expect(() => loadConfig({ REGISTRATION_MODE: 'invitation' })).toThrow(
      /REGISTRATION_MODE must be closed/,
    );
    expect(() => loadConfig({ REGISTRATION_MODE: 'open' })).toThrow(/REGISTRATION_MODE must be closed/);
  });

  it('refuses boot for an unrecognized mode instead of falling back', () => {
    expect(() => loadConfig({ REGISTRATION_MODE: 'public' })).toThrow(/REGISTRATION_MODE/);
    expect(() => loadConfig({ REGISTRATION_MODE: 'CLOSED' })).toThrow(/REGISTRATION_MODE/);
  });
});

describe('public base URL', () => {
  it('normalizes to the origin, dropping path and trailing slash', () => {
    const config = loadConfig({ PUBLIC_BASE_URL: 'http://localhost:3000/app/' });
    expect(config.publicBaseUrl).toBe('http://localhost:3000');
  });

  it('rejects a non-URL value and fails Origin checks closed', () => {
    const config = loadConfig({ PUBLIC_BASE_URL: 'not-a-url' });
    expect(config.publicBaseUrl).toBeUndefined();
    expect(config.warnings.join(' ')).toContain('PUBLIC_BASE_URL');
  });

  it('warns when production uses a non-HTTPS origin', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      PUBLIC_BASE_URL: 'http://example.invalid',
      CF_ACCESS_ENABLED: 'true',
      CF_ACCESS_AUD: 'aud',
      CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
    });
    expect(config.warnings.join(' ')).toContain('PUBLIC_BASE_URL');
  });
});

describe('cookie secure flag', () => {
  it('defaults to true', () => {
    expect(loadConfig({}).cookieSecure).toBe(true);
  });

  it('allows false in development on localhost', () => {
    const config = loadConfig({
      NODE_ENV: 'development',
      COOKIE_SECURE: 'false',
      PUBLIC_BASE_URL: 'http://localhost:3000',
    });
    expect(config.cookieSecure).toBe(false);
  });

  it('allows false in development without a configured origin', () => {
    expect(loadConfig({ COOKIE_SECURE: 'false' }).cookieSecure).toBe(false);
  });

  it('refuses boot for false in production', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        COOKIE_SECURE: 'false',
        CF_ACCESS_ENABLED: 'true',
        CF_ACCESS_AUD: 'aud',
        CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
      }),
    ).toThrow(/COOKIE_SECURE/);
  });

  it('refuses boot for false in development with a non-localhost origin', () => {
    expect(() =>
      loadConfig({
        COOKIE_SECURE: 'false',
        PUBLIC_BASE_URL: 'https://example.invalid',
      }),
    ).toThrow(/COOKIE_SECURE/);
  });

  it('falls back to true with a warning for an unrecognized value', () => {
    const config = loadConfig({ COOKIE_SECURE: 'maybe' });
    expect(config.cookieSecure).toBe(true);
    expect(config.warnings.join(' ')).toContain('COOKIE_SECURE');
  });
});

describe('Cloudflare Access', () => {
  it('defaults to disabled in development without an origin', () => {
    const config = loadConfig({});
    expect(config.cfAccessEnabled).toBe(false);
  });

  it('refuses boot for an unrecognized value', () => {
    expect(() => loadConfig({ CF_ACCESS_ENABLED: 'yes' })).toThrow(/CF_ACCESS_ENABLED/);
  });

  it('refuses boot when enabled without an audience', () => {
    expect(() =>
      loadConfig({ CF_ACCESS_ENABLED: 'true', CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com' }),
    ).toThrow(/CF_ACCESS_AUD/);
  });

  it('refuses boot when enabled without a team domain', () => {
    expect(() => loadConfig({ CF_ACCESS_ENABLED: 'true', CF_ACCESS_AUD: 'aud' })).toThrow(
      /CF_ACCESS_TEAM_DOMAIN/,
    );
  });

  it('accepts a complete enabled configuration', () => {
    const config = loadConfig({
      CF_ACCESS_ENABLED: 'true',
      CF_ACCESS_AUD: 'aud',
      CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
      CF_ACCESS_SERVICE_AUD: 'service-aud',
    });
    expect(config.cfAccessEnabled).toBe(true);
    expect(config.cfAccessAud).toBe('aud');
    expect(config.cfAccessTeamDomain).toBe('team.cloudflareaccess.com');
    expect(config.cfAccessServiceAud).toBe('service-aud');
  });

  it('refuses boot when disabled in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/CF_ACCESS_ENABLED/);
  });

  it('refuses boot when disabled in development with a non-localhost origin', () => {
    expect(() =>
      loadConfig({ CF_ACCESS_ENABLED: 'false', PUBLIC_BASE_URL: 'https://example.invalid' }),
    ).toThrow(/CF_ACCESS_ENABLED/);
  });

  it('allows disabled in development on localhost', () => {
    const config = loadConfig({ PUBLIC_BASE_URL: 'http://localhost:3000' });
    expect(config.cfAccessEnabled).toBe(false);
  });

  it('defaults the JWKS cache TTL and falls back with a warning when invalid', () => {
    expect(loadConfig({}).cfAccessJwksCacheTtlSeconds).toBe(3600);
    expect(loadConfig({ CF_ACCESS_JWKS_CACHE_TTL_SECONDS: '120' }).cfAccessJwksCacheTtlSeconds).toBe(120);
    const invalid = loadConfig({ CF_ACCESS_JWKS_CACHE_TTL_SECONDS: 'soon' });
    expect(invalid.cfAccessJwksCacheTtlSeconds).toBe(3600);
    expect(invalid.warnings.join(' ')).toContain('CF_ACCESS_JWKS_CACHE_TTL_SECONDS');
  });
});

describe('secret presence flags', () => {
  it('records only presence and length for AUTH_SECRET, never the value', () => {
    const configured = loadConfig({ AUTH_SECRET: LONG_SECRET });
    expect(configured.authSecretConfigured).toBe(true);
    expect(configured.authSecretLengthOk).toBe(true);
    expect(JSON.stringify(configured)).not.toContain(LONG_SECRET);

    const short = loadConfig({ AUTH_SECRET: SHORT_SECRET });
    expect(short.authSecretConfigured).toBe(true);
    expect(short.authSecretLengthOk).toBe(false);
    expect(short.warnings.join(' ')).toContain('AUTH_SECRET');

    const missing = loadConfig({});
    expect(missing.authSecretConfigured).toBe(false);
    expect(missing.authSecretLengthOk).toBe(false);
  });

  it('records only presence for SETUP_TOKEN, never the value', () => {
    const configured = loadConfig({ SETUP_TOKEN: LONG_SECRET });
    expect(configured.setupTokenConfigured).toBe(true);
    expect(configured.setupTokenLengthOk).toBe(true);
    expect(JSON.stringify(configured)).not.toContain(LONG_SECRET);
    expect(loadConfig({ SETUP_TOKEN: SHORT_SECRET }).setupTokenLengthOk).toBe(false);
  });

  it('accepts the canonical ENCRYPTION_KEY name', () => {
    const config = loadConfig({ ENCRYPTION_KEY: LONG_SECRET });
    expect(config.encryptionKeyConfigured).toBe(true);
    expect(JSON.stringify(config)).not.toContain(LONG_SECRET);
  });

  it('accepts the legacy SECRETS_ENCRYPTION_KEY alias with a warning', () => {
    const config = loadConfig({ SECRETS_ENCRYPTION_KEY: LONG_SECRET });
    expect(config.encryptionKeyConfigured).toBe(true);
    expect(config.warnings.join(' ')).toContain('ENCRYPTION_KEY');
    expect(JSON.stringify(config)).not.toContain(LONG_SECRET);
  });

  it('refuses boot when AUTH_SECRET equals the encryption key (DA-20-04)', () => {
    expect(() =>
      loadConfig({ AUTH_SECRET: LONG_SECRET, ENCRYPTION_KEY: LONG_SECRET }),
    ).toThrow(/AUTH_SECRET must differ from ENCRYPTION_KEY/);
    expect(() =>
      loadConfig({ AUTH_SECRET: LONG_SECRET, SECRETS_ENCRYPTION_KEY: LONG_SECRET }),
    ).toThrow(/AUTH_SECRET must differ from ENCRYPTION_KEY/);
    expect(() =>
      loadConfig({ AUTH_SECRET: `  ${LONG_SECRET}  `, ENCRYPTION_KEY: LONG_SECRET }),
    ).toThrow(/AUTH_SECRET must differ from ENCRYPTION_KEY/);
  });

  it('accepts distinct AUTH_SECRET and encryption key values', () => {
    const config = loadConfig({
      AUTH_SECRET: LONG_SECRET,
      ENCRYPTION_KEY: 'b'.repeat(40),
    });
    expect(config.authSecretConfigured).toBe(true);
    expect(config.encryptionKeyConfigured).toBe(true);
  });

  it('judges SETUP_TOKEN flags from the trimmed value and warns on surrounding whitespace (DA-03-F09, DA-20-15)', () => {
    const padded = loadConfig({ SETUP_TOKEN: `  ${LONG_SECRET}  ` });
    expect(padded.setupTokenConfigured).toBe(true);
    expect(padded.setupTokenLengthOk).toBe(true);
    expect(padded.warnings.join(' ')).toContain('SETUP_TOKEN has leading or trailing whitespace');
    expect(JSON.stringify(padded)).not.toContain(LONG_SECRET);
    const paddedShort = loadConfig({ SETUP_TOKEN: `  ${SHORT_SECRET}  ` });
    expect(paddedShort.setupTokenConfigured).toBe(true);
    expect(paddedShort.setupTokenLengthOk).toBe(false);
    expect(loadConfig({ SETUP_TOKEN: '   ' }).setupTokenConfigured).toBe(false);
  });

  it('warns when both encryption key names decode to different keys, not when they are two encodings of one key (DA-02-K07, DA-20-10)', () => {
    const keyA = 'aa'.repeat(32);
    const keyB = 'bb'.repeat(32);
    const mismatched = loadConfig({ ENCRYPTION_KEY: keyA, SECRETS_ENCRYPTION_KEY: keyB });
    expect(mismatched.encryptionKeyConfigured).toBe(true);
    expect(mismatched.warnings.join(' ')).toContain('decode to different keys');
    const sameKey = loadConfig({
      ENCRYPTION_KEY: keyA,
      SECRETS_ENCRYPTION_KEY: Buffer.from(keyA, 'hex').toString('base64'),
    });
    expect(sameKey.warnings.join(' ')).not.toContain('decode to different keys');
  });

  it('never puts a secret value in any warning', () => {
    const markerAuth = 'MARKER_AUTH_9f27';
    const markerSetup = 'MARKER_SETUP_9f27';
    const markerEnc = 'MARKER_ENC_9f27';
    const config = loadConfig({
      AUTH_SECRET: markerAuth,
      SETUP_TOKEN: markerSetup,
      ENCRYPTION_KEY: markerEnc,
      // <user> placeholder keeps this marker-only fixture out of secret-scan's credential-DSN pattern; loadConfig treats DATABASE_URL as opaque.
      DATABASE_URL: `postgres://<user>:${markerAuth}@localhost:5432/db`,
    });
    expect(config.warnings.join('\n')).not.toContain(markerAuth);
    expect(config.warnings.join('\n')).not.toContain(markerSetup);
    expect(config.warnings.join('\n')).not.toContain(markerEnc);
  });
});

describe('trust proxy and body limit', () => {
  it('defaults TRUST_PROXY to false and warns on an unrecognized value', () => {
    expect(loadConfig({}).trustProxy).toBe(false);
    expect(loadConfig({ TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    const invalid = loadConfig({ TRUST_PROXY: 'maybe' });
    expect(invalid.trustProxy).toBe(false);
    expect(invalid.warnings.join(' ')).toContain('TRUST_PROXY');
  });

  it('defaults the body limit to 1 MB', () => {
    expect(loadConfig({}).maxBodyBytes).toBe(1048576);
  });

  it('accepts a valid body limit and falls back with a warning when invalid', () => {
    expect(loadConfig({ BODY_LIMIT_BYTES: '65536' }).maxBodyBytes).toBe(65536);
    const invalid = loadConfig({ BODY_LIMIT_BYTES: 'huge' });
    expect(invalid.maxBodyBytes).toBe(1048576);
    expect(invalid.warnings.join(' ')).toContain('BODY_LIMIT_BYTES');
  });

  it('rejects a body limit above the hard cap', () => {
    const config = loadConfig({ BODY_LIMIT_BYTES: '104857601' });
    expect(config.maxBodyBytes).toBe(1048576);
  });
});

describe('JWT audience', () => {
  it('records the configured audience and leaves it undefined when unset', () => {
    expect(loadConfig({}).jwtAudience).toBeUndefined();
    expect(loadConfig({ JWT_AUDIENCE: 'notegen-web' }).jwtAudience).toBe('notegen-web');
  });
});

describe('optional deployment roots (W4-WIRE)', () => {
  it('leaves assetRoot and trashRoot undefined when unset', () => {
    const config = loadConfig({});
    expect(config.assetRoot).toBeUndefined();
    expect(config.trashRoot).toBeUndefined();
  });

  it('reads ASSET_ROOT and TRASH_ROOT verbatim when set', () => {
    const config = loadConfig({ ASSET_ROOT: '/data/assets', TRASH_ROOT: '/data/trash' });
    expect(config.assetRoot).toBe('/data/assets');
    expect(config.trashRoot).toBe('/data/trash');
  });

  it('treats blank roots as unset', () => {
    const config = loadConfig({ ASSET_ROOT: '   ', TRASH_ROOT: '' });
    expect(config.assetRoot).toBeUndefined();
    expect(config.trashRoot).toBeUndefined();
  });
});

describe('health timeouts (DA-09-N10)', () => {
  it('defaults to 2000 ms check and 5000 ms overall', () => {
    const config = loadConfig({});
    expect(config.checkTimeoutMs).toBe(2000);
    expect(config.overallTimeoutMs).toBe(5000);
  });

  it('accepts in-range values', () => {
    const config = loadConfig({ HEALTH_CHECK_TIMEOUT_MS: '100', HEALTH_OVERALL_TIMEOUT_MS: '60000' });
    expect(config.checkTimeoutMs).toBe(100);
    expect(config.overallTimeoutMs).toBe(60000);
  });

  it('refuses boot for an unparseable value instead of falling back to the default', () => {
    expect(() => loadConfig({ HEALTH_CHECK_TIMEOUT_MS: 'soon' })).toThrow(/HEALTH_CHECK_TIMEOUT_MS/);
    expect(() => loadConfig({ HEALTH_OVERALL_TIMEOUT_MS: 'soon' })).toThrow(
      /HEALTH_OVERALL_TIMEOUT_MS/,
    );
  });

  it('refuses Number() forms such as 1e3: the value must be plain digits', () => {
    expect(() => loadConfig({ HEALTH_CHECK_TIMEOUT_MS: '1e3' })).toThrow(/HEALTH_CHECK_TIMEOUT_MS/);
  });

  it('refuses out-of-range values', () => {
    expect(() => loadConfig({ HEALTH_CHECK_TIMEOUT_MS: '99' })).toThrow(/out of range/);
    expect(() => loadConfig({ HEALTH_CHECK_TIMEOUT_MS: '30001' })).toThrow(/out of range/);
    expect(() => loadConfig({ HEALTH_OVERALL_TIMEOUT_MS: '499' })).toThrow(/out of range/);
    expect(() => loadConfig({ HEALTH_OVERALL_TIMEOUT_MS: '60001' })).toThrow(/out of range/);
  });

  it('refuses overall at or below check on the final effective values', () => {
    // A large check with the default overall used to reset overall
    // to 5000, which can still sit below the check.
    expect(() => loadConfig({ HEALTH_CHECK_TIMEOUT_MS: '8000' })).toThrow(
      /HEALTH_OVERALL_TIMEOUT_MS must be larger/,
    );
    expect(() =>
      loadConfig({ HEALTH_CHECK_TIMEOUT_MS: '2000', HEALTH_OVERALL_TIMEOUT_MS: '2000' }),
    ).toThrow(/HEALTH_OVERALL_TIMEOUT_MS must be larger/);
  });
});

describe('secret distinctness (DA-20-16)', () => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const c = 'c'.repeat(40);

  it('refuses boot when AUTH_SECRET equals the encryption key', () => {
    expect(() => loadConfig({ AUTH_SECRET: a, ENCRYPTION_KEY: a })).toThrow(
      /AUTH_SECRET must differ from ENCRYPTION_KEY/,
    );
  });

  it('refuses boot when AUTH_SECRET equals the legacy alias key', () => {
    expect(() => loadConfig({ AUTH_SECRET: a, SECRETS_ENCRYPTION_KEY: a })).toThrow(
      /AUTH_SECRET must differ from ENCRYPTION_KEY/,
    );
  });

  it('refuses boot when AUTH_SECRET equals SETUP_TOKEN', () => {
    expect(() => loadConfig({ AUTH_SECRET: a, SETUP_TOKEN: a, ENCRYPTION_KEY: b })).toThrow(
      /AUTH_SECRET must differ from SETUP_TOKEN/,
    );
  });

  it('refuses boot when SETUP_TOKEN equals the encryption key', () => {
    expect(() => loadConfig({ AUTH_SECRET: a, SETUP_TOKEN: b, ENCRYPTION_KEY: b })).toThrow(
      /SETUP_TOKEN must differ from ENCRYPTION_KEY/,
    );
  });

  it('boots when all three secrets differ', () => {
    const config = loadConfig({ AUTH_SECRET: a, SETUP_TOKEN: b, ENCRYPTION_KEY: c });
    expect(config.authSecretConfigured).toBe(true);
    expect(config.setupTokenConfigured).toBe(true);
    expect(config.encryptionKeyConfigured).toBe(true);
  });

  it('treats whitespace-only values as unset for the comparison', () => {
    const config = loadConfig({ AUTH_SECRET: '   ', SETUP_TOKEN: '   ' });
    expect(config.authSecretConfigured).toBe(false);
    expect(config.setupTokenConfigured).toBe(false);
  });
});

describe('key rotation variables (DA-20-11)', () => {
  it('warns naming ENCRYPTION_KEY_VERSION when it is not a positive integer', () => {
    for (const bad of ['0', 'abc', '1.5', '-2']) {
      const config = loadConfig({ ENCRYPTION_KEY_VERSION: bad });
      expect(config.warnings.join(' ')).toContain('ENCRYPTION_KEY_VERSION');
    }
  });

  it('accepts a valid ENCRYPTION_KEY_VERSION without a warning', () => {
    const config = loadConfig({ ENCRYPTION_KEY_VERSION: '2' });
    expect(config.warnings.join(' ')).not.toContain('ENCRYPTION_KEY_VERSION');
  });

  it('warns naming ENCRYPTION_PREVIOUS_KEYS when an entry is malformed', () => {
    const key = '00'.repeat(32);
    for (const bad of ['not-a-pair', '1=', '2=zzzz', `2=${key},2=${key}`]) {
      const config = loadConfig({ ENCRYPTION_PREVIOUS_KEYS: bad });
      expect(config.warnings.join(' ')).toContain('ENCRYPTION_PREVIOUS_KEYS');
    }
  });

  it('accepts well-formed ENCRYPTION_PREVIOUS_KEYS without a warning', () => {
    const key = '00'.repeat(32);
    const config = loadConfig({ ENCRYPTION_PREVIOUS_KEYS: `2=${key}` });
    expect(config.warnings.join(' ')).not.toContain('ENCRYPTION_PREVIOUS_KEYS');
  });
});
