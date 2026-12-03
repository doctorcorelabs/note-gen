// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Parsing and validation of server environment variables.
//
// Fase 0 rules (desain-health-endpoint.md section 6.3), unchanged:
// - DATABASE_URL and WORKSPACE_ROOT have no silent defaults. When missing,
//   the server still starts, liveness still answers, and readiness fails
//   with a machine error code. A missing config must never be hidden.
// - WORKSPACE_ROOT is the only accepted workspace variable name. No fallback
//   to WORKSPACE_PATH, STORAGE_ROOT, or DATA_ROOT.
// - Only PORT misconfiguration fails startup in Fase 0, because a wrong
//   port makes the server unreachable at all. Every other invalid value
//   falls back to a default plus a startup warning that names the variable
//   only, never its value. Values, in particular DATABASE_URL, are never
//   logged.
//
// Fase 1 additions (desain-auth.md sections 2.1, 4.2, 5.3, 7.6, 13):
// - Auth and security variables are validated here, but secret VALUES are
//   never stored in ServerConfig and never logged. Only presence and
//   length-ok flags are recorded. The auth worker owns secret handling
//   and reads secrets through its own module; this module only proves the
//   deployment named them and that obvious misconfigurations fail closed.
// - Fail-closed boot refusals (loadConfig throws, server.ts exits):
//   an invalid PORT; an unrecognized REGISTRATION_MODE (section 2.1);
//   a REGISTRATION_MODE other than closed (single-account decision,
//   DA-22-07: invitation and open have no implemented flow);
//   an unrecognized CF_ACCESS_ENABLED value (section 7.2); a
//   Cloudflare Access deployment without its audience or team domain;
//   a production deployment with Access verification disabled, and a
//   development deployment with Access disabled but a non-localhost
//   canonical origin (section 7.6); and an insecure cookie flag outside
//   development on localhost (section 4.2). Each refusal message names
//   the variable only, never its value. DA-20-16 adds one more refusal:
//   any two of AUTH_SECRET, SETUP_TOKEN, and the resolved encryption
//   key holding the same value. DA-20-11 adds warnings (not refusals)
//   when ENCRYPTION_KEY_VERSION or ENCRYPTION_PREVIOUS_KEYS is
//   structurally invalid.
// - SETUP_TOKEN is presence-and-length only here on purpose. Whether a
//   missing or short setup token must refuse boot depends on database
//   state (section 2.2: only when no account exists yet), which this
//   module cannot see. The auth worker enforces that boot prerequisite
//   after the database is reachable; this module only records the flags
//   it needs.

// The single secret-normalization helper lives in the key ring
// (DA-03-F09, DA-20-15): trim surrounding whitespace, and a value
// that is empty after trim counts as unset. It is imported here so
// the presence/length flags below can never disagree with the
// runtime value the auth worker resolves from the same raw input.
// Secret values themselves are never stored here and never logged.
import { normalizeSecretValue, resolveEncryptionKeyValue } from '../lib/crypto/key-ring.js';
import {
  validateEncryptionKeyVersion,
  validateEncryptionPreviousKeys,
} from '../lib/crypto/key-ring.js';

export interface ServerConfig {
  host: string;
  port: number;
  databaseUrl: string | undefined;
  // Fase 2, S-P0-13 (AD-1112 D1): the PARENT workspace root,
  // holding one subdirectory per workspace
  // (`<root>/<userId>/<workspaceId>/`, desain-auth 9.3). No file
  // route operates on this directory directly; each request
  // derives its workspace directory from the resolved identity
  // (services/workspace/roots.ts).
  workspaceRoot: string | undefined;
  // Optional deployment roots (W4-WIRE). assetRoot is the
  // dedicated asset store root OUTSIDE the workspace tree
  // (desain V1-14: assets must never live under the workspace
  // root); trashRoot overrides the sibling trash default
  // (desain-workspace-api.md section 5.1). Fase 2, S-P0-13/14
  // (AD-1112 D3): trashRoot is the PARENT trash root, holding
  // one subdirectory per workspace
  // (`<trashRoot>/<userId>/<workspaceId>/`). Both are optional so
  // existing config literals keep compiling: when unset, the
  // owning routes fail closed per request (assets) or fall back
  // to the derived default (trash). No silent derivation from
  // the workspace root is ever applied to assets.
  assetRoot?: string | undefined;
  trashRoot?: string | undefined;
  nodeEnv: 'development' | 'production';
  logLevel: string;
  checkTimeoutMs: number;
  overallTimeoutMs: number;
  warnings: string[];
  // loadConfig only ever produces 'closed' (see the parse below):
  // 'invitation' and 'open' stay in the type so a programmatically
  // built context carrying them is refused loudly by the auth-core
  // registration guard instead of silently accepted.
  registrationMode: 'closed' | 'invitation' | 'open';
  publicBaseUrl: string | undefined;
  trustProxy: boolean;
  cookieSecure: boolean;
  cfAccessEnabled: boolean;
  cfAccessTeamDomain: string | undefined;
  cfAccessAud: string | undefined;
  cfAccessServiceAud: string | undefined;
  cfAccessJwksCacheTtlSeconds: number;
  jwtAudience: string | undefined;
  authSecretConfigured: boolean;
  authSecretLengthOk: boolean;
  encryptionKeyConfigured: boolean;
  setupTokenConfigured: boolean;
  setupTokenLengthOk: boolean;
  maxBodyBytes: number;
  // Deep Search PubMed identity (F2-2, wave G-F2-2b; design 3.4,
  // decision 3). The E-utilities tool name defaults to "notegen";
  // the contact email has no default and the PubMed collector
  // fails closed without it. Neither value is a credential, but
  // warnings still name the variable only, never the value.
  ncbiEutilsTool?: string | undefined;
  ncbiEutilsEmail?: string | undefined;
  // Deep Search Exa key (F2-2, wave G-F2-2c; design 3.4,
  // decision 2). The paid Exa API key lives in server env only,
  // installed by Daivan through the existing secret path; it is
  // never accepted from job input, never logged, and warnings
  // name the variable only. Without it the Exa collector stage
  // is recorded skipped as explicitly unavailable.
  exaApiKey?: string | undefined;
  // Per-call Exa cost estimate (decimal string, USD) used for
  // the pre-call budget guard when the API reports no cost.
  exaCostPerCallUsd?: string | undefined;
}

export const DEFAULT_PORT = 3001;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_CHECK_TIMEOUT_MS = 2000;
export const DEFAULT_OVERALL_TIMEOUT_MS = 5000;
// DA-09-N10: health timeout bounds. A per-check timeout below
// 100 ms trips on any slow check and one above 30 s stalls
// readiness past any caller budget; the overall budget must
// cover at least one check plus margin (500 ms floor) and must
// stay within a minute.
export const MIN_CHECK_TIMEOUT_MS = 100;
export const MAX_CHECK_TIMEOUT_MS = 30000;
export const MIN_OVERALL_TIMEOUT_MS = 500;
export const MAX_OVERALL_TIMEOUT_MS = 60000;
export const DEFAULT_BODY_LIMIT_BYTES = 1048576;
export const MAX_BODY_LIMIT_BYTES = 104857600;
export const DEFAULT_JWKS_CACHE_TTL_SECONDS = 3600;
export const MIN_SECRET_LENGTH = 32;

const LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_PORT;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error('PORT is not valid: it must be an integer from 1 to 65535.');
  }
  return n;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    return undefined;
  }
  return n;
}

// DA-09-N10: strict decimal integer for the health timeouts.
// parsePositiveInt accepts Number() forms such as "1e3" (1000)
// and "0x10" (16); a timeout var must be plain digits so the
// configured value is exactly the value an operator reads.
function parseHealthTimeoutMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    return undefined;
  }
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n <= 0) {
    return undefined;
  }
  return n;
}

function parseBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'true') {
    return true;
  }
  if (lowered === 'false') {
    return false;
  }
  return undefined;
}

function nonEmpty(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  return raw.trim();
}

// Normalize a configured base URL to its origin (scheme + host + port),
// which is the only form used for Origin comparison. Returns undefined
// when the value cannot be parsed as an absolute URL.
function normalizeOrigin(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

function isLocalhostOrigin(origin: string | undefined): boolean {
  if (origin === undefined) {
    return false;
  }
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const warnings: string[] = [];
  const port = parsePort(env.PORT);

  let host = DEFAULT_HOST;
  if (env.HOST !== undefined) {
    const parsed = nonEmpty(env.HOST);
    if (parsed === undefined) {
      warnings.push('HOST is empty, using the default.');
    } else {
      host = parsed;
    }
  }

  const databaseUrl = nonEmpty(env.DATABASE_URL);
  if (databaseUrl === undefined) {
    warnings.push('DATABASE_URL is not set; readiness will fail until it is set.');
  }

  const workspaceRoot = nonEmpty(env.WORKSPACE_ROOT);
  if (workspaceRoot === undefined) {
    warnings.push('WORKSPACE_ROOT is not set; readiness will fail until it is set.');
  }

  // Optional roots: no warning when unset. Assets fail closed per
  // request without ASSET_ROOT, and trash falls back to its
  // derived sibling default without TRASH_ROOT; neither blocks
  // readiness, so neither belongs in the boot warnings.
  const assetRoot = nonEmpty(env.ASSET_ROOT);
  const trashRoot = nonEmpty(env.TRASH_ROOT);

  let nodeEnv: 'development' | 'production' = 'development';
  if (env.NODE_ENV === 'production') {
    nodeEnv = 'production';
  } else if (env.NODE_ENV !== undefined && env.NODE_ENV !== 'development') {
    warnings.push('NODE_ENV is not recognized, using development.');
  }

  let logLevel = 'info';
  if (env.LOG_LEVEL !== undefined) {
    if (LOG_LEVELS.has(env.LOG_LEVEL)) {
      logLevel = env.LOG_LEVEL;
    } else {
      warnings.push('LOG_LEVEL is not recognized, using info.');
    }
  }

  // DA-09-N10: health timeouts are bounded and fail closed. An
  // unbounded check timeout can stall readiness past any caller
  // budget, and a silent fallback to the default hides a bad
  // value; a misconfigured server refuses to boot instead of
  // starting with a timeout nobody asked for.
  let checkTimeoutMs = DEFAULT_CHECK_TIMEOUT_MS;
  if (env.HEALTH_CHECK_TIMEOUT_MS !== undefined && nonEmpty(env.HEALTH_CHECK_TIMEOUT_MS) !== undefined) {
    const parsed = parseHealthTimeoutMs(env.HEALTH_CHECK_TIMEOUT_MS);
    if (parsed === undefined) {
      throw new Error('HEALTH_CHECK_TIMEOUT_MS is not valid: it must be a positive integer.');
    }
    if (parsed < MIN_CHECK_TIMEOUT_MS || parsed > MAX_CHECK_TIMEOUT_MS) {
      throw new Error(
        `HEALTH_CHECK_TIMEOUT_MS is out of range: it must be from ${MIN_CHECK_TIMEOUT_MS} to ${MAX_CHECK_TIMEOUT_MS}.`,
      );
    }
    checkTimeoutMs = parsed;
  }

  let overallTimeoutMs = DEFAULT_OVERALL_TIMEOUT_MS;
  if (env.HEALTH_OVERALL_TIMEOUT_MS !== undefined && nonEmpty(env.HEALTH_OVERALL_TIMEOUT_MS) !== undefined) {
    const parsed = parseHealthTimeoutMs(env.HEALTH_OVERALL_TIMEOUT_MS);
    if (parsed === undefined) {
      throw new Error('HEALTH_OVERALL_TIMEOUT_MS is not valid: it must be a positive integer.');
    }
    if (parsed < MIN_OVERALL_TIMEOUT_MS || parsed > MAX_OVERALL_TIMEOUT_MS) {
      throw new Error(
        `HEALTH_OVERALL_TIMEOUT_MS is out of range: it must be from ${MIN_OVERALL_TIMEOUT_MS} to ${MAX_OVERALL_TIMEOUT_MS}.`,
      );
    }
    overallTimeoutMs = parsed;
  }

  // DA-09-N10: the overall budget must exceed the per-check
  // budget on the FINAL effective values, not only on the raw
  // ones. Resetting overall to the default when check was
  // configured large could still leave overall below check.
  if (overallTimeoutMs <= checkTimeoutMs) {
    throw new Error('HEALTH_OVERALL_TIMEOUT_MS must be larger than HEALTH_CHECK_TIMEOUT_MS.');
  }

  let registrationMode: 'closed' | 'invitation' | 'open' = 'closed';
  if (env.REGISTRATION_MODE !== undefined && nonEmpty(env.REGISTRATION_MODE) !== undefined) {
    const raw = nonEmpty(env.REGISTRATION_MODE);
    if (raw === 'closed') {
      registrationMode = raw;
    } else if (raw === 'invitation' || raw === 'open') {
      // Single-account decision (DA-22-07): these modes have no
      // implemented flow. Refusing boot is the enforcement; a
      // warning would let an operator believe registration works
      // when it does not. The message names the variable only.
      throw new Error(
        'REGISTRATION_MODE must be closed: invitation and open registration are not implemented.',
      );
    } else {
      throw new Error('REGISTRATION_MODE is not recognized: it must be closed.');
    }
  }

  let publicBaseUrl: string | undefined;
  if (env.PUBLIC_BASE_URL !== undefined && nonEmpty(env.PUBLIC_BASE_URL) !== undefined) {
    const raw = nonEmpty(env.PUBLIC_BASE_URL);
    const origin = normalizeOrigin(raw);
    if (origin === undefined || origin === 'null') {
      warnings.push('PUBLIC_BASE_URL is not a valid absolute URL; Origin checks will fail closed.');
    } else {
      publicBaseUrl = origin;
      if (raw !== undefined && raw !== origin && !raw.startsWith(`${origin}/`)) {
        warnings.push('PUBLIC_BASE_URL has a non-origin part; only its origin is used.');
      }
      if (nodeEnv === 'production' && !origin.startsWith('https://')) {
        warnings.push('PUBLIC_BASE_URL is not HTTPS in production.');
      }
    }
  } else if (env.PUBLIC_BASE_URL !== undefined) {
    warnings.push('PUBLIC_BASE_URL is empty; Origin checks will fail closed.');
  }

  let trustProxy = false;
  if (env.TRUST_PROXY !== undefined && nonEmpty(env.TRUST_PROXY) !== undefined) {
    const parsed = parseBoolean(env.TRUST_PROXY);
    if (parsed === undefined) {
      warnings.push('TRUST_PROXY is not recognized, using false.');
    } else {
      trustProxy = parsed;
    }
  }

  let cookieSecure = true;
  if (env.COOKIE_SECURE !== undefined && nonEmpty(env.COOKIE_SECURE) !== undefined) {
    const parsed = parseBoolean(env.COOKIE_SECURE);
    if (parsed === undefined) {
      warnings.push('COOKIE_SECURE is not recognized, using true.');
    } else {
      cookieSecure = parsed;
    }
  }
  if (cookieSecure === false) {
    const devLocalhost = nodeEnv === 'development' && (publicBaseUrl === undefined || isLocalhostOrigin(publicBaseUrl));
    if (!devLocalhost) {
      throw new Error(
        'COOKIE_SECURE=false is only allowed when NODE_ENV is development and PUBLIC_BASE_URL is localhost.',
      );
    }
  }

  let cfAccessEnabled = false;
  if (env.CF_ACCESS_ENABLED !== undefined && nonEmpty(env.CF_ACCESS_ENABLED) !== undefined) {
    const parsed = parseBoolean(env.CF_ACCESS_ENABLED);
    if (parsed === undefined) {
      throw new Error('CF_ACCESS_ENABLED is not recognized: it must be true or false.');
    } else {
      cfAccessEnabled = parsed;
    }
  }
  const cfAccessTeamDomain = nonEmpty(env.CF_ACCESS_TEAM_DOMAIN);
  const cfAccessAud = nonEmpty(env.CF_ACCESS_AUD);
  const cfAccessServiceAud = nonEmpty(env.CF_ACCESS_SERVICE_AUD);
  if (cfAccessEnabled) {
    if (cfAccessAud === undefined) {
      throw new Error('CF_ACCESS_AUD must be set when CF_ACCESS_ENABLED is true.');
    }
    if (cfAccessTeamDomain === undefined) {
      throw new Error('CF_ACCESS_TEAM_DOMAIN must be set when CF_ACCESS_ENABLED is true.');
    }
  } else if (nodeEnv === 'production') {
    throw new Error('CF_ACCESS_ENABLED must be true when NODE_ENV is production.');
  } else if (publicBaseUrl !== undefined && !isLocalhostOrigin(publicBaseUrl)) {
    // Disabled Access is only allowed for local development: a
    // non-localhost canonical origin means the deployment is reachable
    // beyond localhost, where the Access perimeter must be on. An
    // unset PUBLIC_BASE_URL keeps the local-dev assumption.
    throw new Error(
      'CF_ACCESS_ENABLED must be true when PUBLIC_BASE_URL is not localhost.',
    );
  }

  let cfAccessJwksCacheTtlSeconds = DEFAULT_JWKS_CACHE_TTL_SECONDS;
  if (env.CF_ACCESS_JWKS_CACHE_TTL_SECONDS !== undefined && nonEmpty(env.CF_ACCESS_JWKS_CACHE_TTL_SECONDS) !== undefined) {
    const parsed = parsePositiveInt(env.CF_ACCESS_JWKS_CACHE_TTL_SECONDS);
    if (parsed === undefined) {
      warnings.push('CF_ACCESS_JWKS_CACHE_TTL_SECONDS is not valid, using the default.');
    } else {
      cfAccessJwksCacheTtlSeconds = parsed;
    }
  }

  const jwtAudience = nonEmpty(env.JWT_AUDIENCE);

  const authSecretRaw = env.AUTH_SECRET;
  const authSecretConfigured = nonEmpty(authSecretRaw) !== undefined;
  const authSecretLengthOk = authSecretConfigured && (authSecretRaw as string).trim().length >= MIN_SECRET_LENGTH;
  if (!authSecretConfigured) {
    warnings.push('AUTH_SECRET is not set; authentication will fail closed until it is set.');
  } else if (!authSecretLengthOk) {
    warnings.push('AUTH_SECRET is shorter than the required minimum length.');
  }

  // Canonical name is ENCRYPTION_KEY (desain-auth.md section 1.4).
  // server/.env.example also names SECRETS_ENCRYPTION_KEY from the Fase 0
  // hygiene draft. Either name counts as configured; the secret owner
  // decides the single canonical name before the first deploy. Only the
  // presence flag is recorded, never the value. Resolution is shared
  // with the auth worker and the key ring (DA-02-K07, DA-20-10): the
  // canonical name wins, the alias is a fallback only, and both names
  // set to different keys is a boot warning here and a hard failure
  // when the settings cipher loads.
  const keyResolution = resolveEncryptionKeyValue(env);
  const encryptionKeyConfigured = keyResolution.raw !== undefined;
  if (!encryptionKeyConfigured) {
    warnings.push('ENCRYPTION_KEY is not set; sealed secrets cannot be handled until it is set.');
  } else if (!keyResolution.canonicalSet) {
    warnings.push('Only SECRETS_ENCRYPTION_KEY is set; the canonical name is ENCRYPTION_KEY.');
  }
  if (keyResolution.mismatch) {
    warnings.push(
      'ENCRYPTION_KEY and SECRETS_ENCRYPTION_KEY decode to different keys; the canonical value is used for TOTP and the settings cipher refuses to load until the mismatch is resolved.',
    );
  }

 // DA-20-11: ENCRYPTION_KEY_VERSION and ENCRYPTION_PREVIOUS_KEYS
 // are not validated by the key-ring until a cipher is built, and a
 // bad value then fails silently inside the key-ring (see DA-20-03).
 // Validate the structure here so the operator gets a boot warning
 // naming the variable. Warnings only: the key-ring still fails
 // closed when a cipher is actually built. The full rotation
 // procedure lives in the V3-10b report (see the header of
 // server/src/lib/crypto/key-ring.ts); this warning names the
 // variable so the operator knows which rotation input to fix.
 const keyVersionProblem = validateEncryptionKeyVersion(env.ENCRYPTION_KEY_VERSION);
 if (keyVersionProblem !== null) {
   warnings.push(`${keyVersionProblem}; see the key rotation procedure in the V3-10b report.`);
 }
 const previousKeysProblem = validateEncryptionPreviousKeys(env.ENCRYPTION_PREVIOUS_KEYS);
 if (previousKeysProblem !== null) {
   warnings.push(`${previousKeysProblem}; see the key rotation procedure in the V3-10b report.`);
 }

 // DA-20-16: the three application secrets must all differ from one
 // another. DA-20-04 covers AUTH_SECRET vs the encryption key; this
 // extends the same rule to the other two pairs (AUTH_SECRET vs
 // SETUP_TOKEN, SETUP_TOKEN vs the encryption key), because a setup
 // token equal to either long-lived key hands that key to anyone who
 // learns the setup token. The encryption key resolves the same way
 // as the TOTP path: canonical ENCRYPTION_KEY first, legacy
 // SECRETS_ENCRYPTION_KEY alias when the canonical name is unset.
 // Whitespace-only values count as unset on every side (nonEmpty).
 // Fail-closed: a collision throws, like the DA-20-04 pair.
 // Overlap note: W7-A implements the DA-20-04 pair in its own
 // worktree (fase2/gf26-w7-a); the merge executor reconciles the
 // two into one check.
 const authSecretValue = nonEmpty(env.AUTH_SECRET);
 const encryptionKeyValue =
   nonEmpty(env.ENCRYPTION_KEY) ?? nonEmpty(env.SECRETS_ENCRYPTION_KEY);
 const setupTokenValue = nonEmpty(env.SETUP_TOKEN);
 if (authSecretValue !== undefined && encryptionKeyValue !== undefined && authSecretValue === encryptionKeyValue) {
   throw new Error('AUTH_SECRET must differ from ENCRYPTION_KEY.');
 }
 if (authSecretValue !== undefined && setupTokenValue !== undefined && authSecretValue === setupTokenValue) {
   throw new Error('AUTH_SECRET must differ from SETUP_TOKEN.');
 }
 if (setupTokenValue !== undefined && encryptionKeyValue !== undefined && setupTokenValue === encryptionKeyValue) {
   throw new Error('SETUP_TOKEN must differ from ENCRYPTION_KEY.');
 }

  const setupTokenRaw = env.SETUP_TOKEN;
  // The flag is computed from the normalized value (DA-03-F09,
  // DA-20-15): the runtime comparison in the auth worker uses the
  // same trimmed value, so a token with surrounding whitespace can
  // no longer pass the length check yet fail every setup attempt.
  // A raw value that differs from its trimmed form is a boot
  // warning naming the variable only, never the value; it is not a
  // boot refusal (only the refusals listed in the header refuse
  // boot), because trimming already removes the hazard.
  const setupToken = normalizeSecretValue(setupTokenRaw);
  const setupTokenConfigured = setupToken !== undefined;
  const setupTokenLengthOk = setupTokenConfigured && (setupToken as string).length >= MIN_SECRET_LENGTH;
  if (!setupTokenConfigured) {
    warnings.push('SETUP_TOKEN is not set; first-account setup cannot run until it is set.');
  } else if (!setupTokenLengthOk) {
    warnings.push('SETUP_TOKEN is shorter than the required minimum length.');
  }
  if (setupToken !== undefined && setupTokenRaw !== undefined && setupToken !== setupTokenRaw) {
    warnings.push('SETUP_TOKEN has leading or trailing whitespace; the trimmed value is used.');
  }

  let maxBodyBytes = DEFAULT_BODY_LIMIT_BYTES;
  if (env.BODY_LIMIT_BYTES !== undefined && nonEmpty(env.BODY_LIMIT_BYTES) !== undefined) {
    const parsed = parsePositiveInt(env.BODY_LIMIT_BYTES);
    if (parsed === undefined || parsed > MAX_BODY_LIMIT_BYTES) {
      warnings.push('BODY_LIMIT_BYTES is not valid, using the default.');
    } else {
      maxBodyBytes = parsed;
    }
  }

  // Deep Search E-utilities identity (decision 3): tool defaults
  // to "notegen"; the contact email must be configured explicitly.
  // A malformed email is treated as unset so the collector fails
  // closed instead of identifying itself wrongly to NCBI.
  const ncbiEutilsTool = nonEmpty(env.NCBI_EUTILS_TOOL) ?? 'notegen';
  let ncbiEutilsEmail = nonEmpty(env.NCBI_EUTILS_EMAIL);
  if (ncbiEutilsEmail !== undefined && !ncbiEutilsEmail.includes('@')) {
    warnings.push('NCBI_EUTILS_EMAIL is not valid; the Deep Search PubMed collector will fail closed.');
    ncbiEutilsEmail = undefined;
  } else if (ncbiEutilsEmail === undefined) {
    warnings.push('NCBI_EUTILS_EMAIL is not set; the Deep Search PubMed collector will fail closed until it is set.');
  }

  // Deep Search Exa key (decision 2): server env only. The value
  // is a credential: it is never echoed into warnings or logs,
  // only its presence is reported. An unset key leaves the Exa
  // stage explicitly unavailable (recorded skipped per job).
  const exaApiKey = nonEmpty(env.EXA_API_KEY);
  if (exaApiKey === undefined) {
    warnings.push('EXA_API_KEY is not set; the Deep Search Exa collector stage will be skipped until it is set.');
  }
  let exaCostPerCallUsd = nonEmpty(env.EXA_COST_PER_CALL_USD);
  if (exaCostPerCallUsd !== undefined) {
    const parsedCost = Number(exaCostPerCallUsd);
    if (!Number.isFinite(parsedCost) || parsedCost <= 0 || parsedCost > 0.15) {
      warnings.push('EXA_COST_PER_CALL_USD is not valid; the default per-call estimate will be used.');
      exaCostPerCallUsd = undefined;
    }
  }

  return {
    host,
    port,
    databaseUrl,
    workspaceRoot,
    assetRoot,
    trashRoot,
    nodeEnv,
    logLevel,
    checkTimeoutMs,
    overallTimeoutMs,
    warnings,
    registrationMode,
    publicBaseUrl,
    trustProxy,
    cookieSecure,
    cfAccessEnabled,
    cfAccessTeamDomain,
    cfAccessAud,
    cfAccessServiceAud,
    cfAccessJwksCacheTtlSeconds,
    jwtAudience,
    authSecretConfigured,
    authSecretLengthOk,
    encryptionKeyConfigured,
    setupTokenConfigured,
    setupTokenLengthOk,
    maxBodyBytes,
    ncbiEutilsTool,
    ncbiEutilsEmail,
    exaApiKey,
    exaCostPerCallUsd,
  };
}
