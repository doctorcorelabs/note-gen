// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Auth context: the assembled dependencies of the auth core. The
// context is built once per application in buildApp (see app.ts) and
// passed explicitly to route registration, verifiers, and the auth
// service. Secrets are read from the process environment by value
// here, and only here: config/env.ts deliberately keeps only
// presence/length flags, and this module is the one place that
// holds secret values in memory. No secret value is ever logged.
//
// When the database is not configured, the store is null and every
// auth path fails closed (verifiers return null/false, handlers
// answer 503). The application still boots so health endpoints keep
// reporting ready state honestly. When a database URL is configured
// but unusable, the store is likewise null: startup must not crash
// on a database the health checks are meant to report on.
//
// Tests construct contexts directly with a fake store and a fast
// test-only hasher; production always uses Argon2PasswordHasher.

import { randomBytes } from 'node:crypto';
import { createDb, type DbHandle } from '../db/index.js';
import type { ServerConfig } from '../config/env.js';
import { MIN_SECRET_LENGTH } from '../config/env.js';
import { normalizeSecretValue, resolveEncryptionKeyValue } from '../lib/crypto/key-ring.js';
import { ApiError } from '../plugins/envelope.js';
import { Argon2PasswordHasher, type PasswordHasher } from './passwords.js';
import { DrizzleAuthStore, type AuthStore } from './store.js';

export interface AuthContext {
  store: AuthStore | null;
  hasher: PasswordHasher;
  authSecret: string | undefined;
  setupToken: string | undefined;
  // Length flag for the configured setup token (DA-02-F15): the
  // setup handler refuses setup while this is false, so a short or
  // missing token can never guard setup, including on the AD-72
  // warn-and-continue path where boot proceeded without the
  // prerequisite. Computed from the normalized token when the
  // override is absent.
  setupTokenLengthOk: boolean;
  encryptionKey: string | undefined;
  // Retired encryption key values, in trial order, for opening
  // TOTP seals made before a rotation (DA-02-K02). Parsed from
  // ENCRYPTION_PREVIOUS_KEYS in the same `version=key` comma
  // form as the envelope key ring (lib/crypto/key-ring.ts).
  // Decryption-only: sealing always uses encryptionKey. Empty
  // when unconfigured.
  previousEncryptionKeys: readonly string[];
  canonicalOrigin: string | undefined;
  trustProxy: boolean;
  cookieSecure: boolean;
  registrationMode: ServerConfig['registrationMode'];
  clock: () => number;
  dummyPasswordHash: () => Promise<string>;
  close: () => Promise<void>;
}


export interface AuthContextOverrides {
  store?: AuthStore | null;
  hasher?: PasswordHasher;
  authSecret?: string | undefined;
  setupToken?: string | undefined;
  setupTokenLengthOk?: boolean;
  encryptionKey?: string | undefined;
  previousEncryptionKeys?: readonly string[];
  canonicalOrigin?: string | undefined;
  trustProxy?: boolean;
  cookieSecure?: boolean;
  registrationMode?: ServerConfig['registrationMode'];
  clock?: () => number;
}

export function createAuthContext(overrides: AuthContextOverrides = {}): AuthContext {
  const hasher = overrides.hasher ?? new Argon2PasswordHasher();
  let dummyHashPromise: Promise<string> | null = null;
  // The dummy password is generated fresh per context at runtime, so
  // no password literal exists in the source. It is hashed once and
  // cached; its only purpose is to give unknown-email logins the same
  // Argon2 cost as a real verification (anti-enumeration timing).
  let dummyPassword: string | null = null;
  // Secret values are normalized once here (DA-03-F09, DA-20-15):
  // surrounding whitespace is trimmed and a whitespace-only value
  // counts as unset, so the runtime value can never disagree with
  // the length flag computed from it. AUTH_SECRET is deliberately
  // NOT trimmed: it is used raw as an HMAC key everywhere, so
  // trimming it would silently rotate every derived value; there
  // is no comparison mismatch for it to fix.
  const setupToken = normalizeSecretValue(overrides.setupToken);
  return {
    store: overrides.store ?? null,
    hasher,
    authSecret: overrides.authSecret,
    setupToken,
    setupTokenLengthOk:
      overrides.setupTokenLengthOk ?? (setupToken !== undefined && setupToken.length >= MIN_SECRET_LENGTH),
    encryptionKey: normalizeSecretValue(overrides.encryptionKey),
    previousEncryptionKeys: overrides.previousEncryptionKeys ?? [],
    canonicalOrigin: overrides.canonicalOrigin,
    trustProxy: overrides.trustProxy ?? false,
    cookieSecure: overrides.cookieSecure ?? false,
    registrationMode: overrides.registrationMode ?? 'closed',
    clock: overrides.clock ?? (() => Date.now()),
    dummyPasswordHash: () => {
      dummyPassword ??= randomBytes(32).toString('base64url');
      // DA-02-F20: a rejected first hash must not poison the cache
      // forever. On rejection the cached promise is cleared before
      // the error propagates, so the next unknown-email login
      // retries the hash instead of replaying the same rejection
      // (500) for the life of the context.
      dummyHashPromise ??= hasher.hash(dummyPassword).catch((error: unknown) => {
        dummyHashPromise = null;
        throw error;
      });
      return dummyHashPromise;
    },
    close: async () => {},
  };
}

export interface SetupPrerequisiteFlags {
  setupTokenConfigured: boolean;
  setupTokenLengthOk: boolean;
}

// Builds the production context from the validated server config.
// Secret values come from the process environment: AUTH_SECRET,
// SETUP_TOKEN, ENCRYPTION_KEY (canonical; SECRETS_ENCRYPTION_KEY is
// accepted as an alias, matching loadConfig behavior; whether the
// alias is removed is an open integrator decision, recorded in the
// V3-01b report). The database handle is isolated per application
// (createDb, not the process singleton) so buildApp stays safe to
// call repeatedly in tests; close() ends the handle.
// Parses ENCRYPTION_PREVIOUS_KEYS (DA-02-K02): a comma-separated
// list in the key-ring `version=key` form, exactly like
// loadKeyRingFromEnv in lib/crypto/key-ring.ts. Only the key values
// are kept, in listed order; the versions are not needed for the
// TOTP trial because v1 seals do not record which previous key
// sealed them, so every previous key is tried in order. A malformed
// entry throws, so a misconfigured rotation fails boot loudly
// instead of silently trialing zero keys. Key material is never
// included in the error and never logged.
export function parsePreviousEncryptionKeys(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === '') {
    return [];
  }
  const values: string[] = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (trimmed === '') {
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      throw new Error('ENCRYPTION_PREVIOUS_KEYS entries must use version=key form');
    }
    const value = trimmed.slice(eq + 1).trim();
    if (value === '') {
      throw new Error('ENCRYPTION_PREVIOUS_KEYS entries must use version=key form');
    }
    values.push(value);
  }
  return values;
}

export function createAuthContextFromConfig(
  config: ServerConfig,
  overrides: AuthContextOverrides = {},
): AuthContext {
  let handle: DbHandle | null = null;
  let store: AuthStore | null = null;
  if (overrides.store !== undefined) {
    store = overrides.store;
  } else if (config.databaseUrl !== undefined && config.databaseUrl.trim() !== '') {
    try {
      handle = createDb(config.databaseUrl);
      store = new DrizzleAuthStore(handle.db);
    } catch {
      handle = null;
      store = null;
    }
  }
  // The encryption key is resolved through the shared resolver
  // (DA-02-K07, DA-20-10): the canonical ENCRYPTION_KEY wins, the
  // legacy SECRETS_ENCRYPTION_KEY is a fallback only, and a
  // mismatch between the two is a boot warning in env config and a
  // hard failure when the settings cipher loads. Whether the alias
  // is removed stays an open integrator decision (recorded in the
  // V3-01b report; server/.env.example already says the alias is
  // not for new deployments).
  const encryptionKey =
    overrides.encryptionKey ?? resolveEncryptionKeyValue(process.env).raw ?? undefined;
  const previousEncryptionKeys =
    overrides.previousEncryptionKeys ?? parsePreviousEncryptionKeys(process.env.ENCRYPTION_PREVIOUS_KEYS);
  const base = createAuthContext({
    store,
    authSecret: overrides.authSecret ?? process.env.AUTH_SECRET ?? undefined,
    setupToken: overrides.setupToken ?? process.env.SETUP_TOKEN ?? undefined,
    encryptionKey,
    previousEncryptionKeys,
    canonicalOrigin: overrides.canonicalOrigin ?? config.publicBaseUrl,
    trustProxy: overrides.trustProxy ?? config.trustProxy,
    cookieSecure: overrides.cookieSecure ?? config.cookieSecure,
    registrationMode: overrides.registrationMode ?? config.registrationMode,
    clock: overrides.clock,
    hasher: overrides.hasher,
  });
  let closed = false;
  return {
    ...base,
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      if (handle !== null) {
        await handle.close();
      }
    },
  };
}

// Returns the store or throws a 503. Auth handlers call this at the
// top of every database-backed path; verifiers instead treat a null
// store as "no valid session" and return null/false.
export function requireStore(context: AuthContext): AuthStore {
  if (context.store === null) {
    throw ApiError.serviceUnavailable('The database is not available.');
  }
  return context.store;
}

// SETUP_TOKEN boot prerequisite (V2-02 handoff, desain-auth.md
// section 2.1): when the installation is not complete, boot must
// refuse unless a setup token of sufficient length is configured.
// The predicate is the same isInstallationCompleted the setup gate
// uses (DA-03-F11): the old user-count predicate refused boot when
// the only account had been deleted after installation completed,
// even though the setup endpoint was already 404 and the token
// granted nothing. Returns 'ok' or 'refused'; database errors
// propagate so the caller (server.ts) can warn and continue when
// migrations have not run yet, instead of refusing boot for an
// unmigrated database. NOTE: aligning the predicate changes the
// refused semantics AD-72 recorded (a completed installation with
// zero accounts no longer refuses); an AD-72 addendum is owed to
// record the change.
export async function checkSetupBootPrerequisite(
  store: AuthStore,
  flags: SetupPrerequisiteFlags,
): Promise<'ok' | 'refused'> {
  if (await store.isInstallationCompleted()) {
    return 'ok';
  }
  if (!flags.setupTokenConfigured || !flags.setupTokenLengthOk) {
    return 'refused';
  }
  return 'ok';
}

// Single-account boot prerequisite (DA-22-01/02/03, S-P0-13/S-P0-14/
// S-P0-15): the file layer shares one filesystem root across
// accounts, so a deployment that has chosen single-account must
// refuse to serve when the database holds more than one account.
// Returns 'ok' or 'refused'; database errors propagate so the caller
// (server.ts) can warn and continue when migrations have not run
// yet, the same rule as the setup prerequisite above. A count of
// zero is 'ok': the first account is still to be created through
// setup.
export async function checkSingleAccountPrerequisite(store: AuthStore): Promise<'ok' | 'refused'> {
  const userCount = await store.getUserCount();
  if (userCount > 1) {
    return 'refused';
  }
  return 'ok';
}
