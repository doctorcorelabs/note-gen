// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Auth value constants (Fase 1, V3-01b). Single source for the numeric
// security values from desain-auth.md section 8.2 (F1-06) and section 6
// (rate limits). These are code constants, not environment variables:
// changing a value that weakens security requires a recorded amendment
// (desain-auth.md section 8.2). The worker heartbeat values are recorded
// here for the runbook; the heartbeat itself belongs to the worker owner
// (V3-39 / T16), not to auth.

export const SESSION_ABSOLUTE_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
export const LAST_SEEN_THROTTLE_MS = 15 * 60 * 1000;
export const STEP_UP_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_CHALLENGE_MS = 5 * 60 * 1000;
export const LOGIN_CHALLENGE_MAX_ATTEMPTS = 5;

export const TOTP_STEP_SECONDS = 30;
export const TOTP_WINDOW_STEPS = 1;
export const TOTP_DIGITS = 6;

export const WORKER_HEARTBEAT_INTERVAL_MS = 60 * 1000;
export const WORKER_STALE_MS = 5 * 60 * 1000;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export const ARGON2_MEMORY_COST_KIB = 19456;
export const ARGON2_TIME_COST = 2;
export const ARGON2_PARALLELISM = 1;
export const ARGON2_HASH_LENGTH = 32;
export const ARGON2_SALT_LENGTH = 16;

export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_ACCOUNT_IP_FAILURE_LIMIT = 5;
export const LOGIN_IP_FAILURE_LIMIT = 20;
export const LOCKOUT_FAILURE_THRESHOLD = 5;
export const LOCKOUT_DURATIONS_MS = [
  15 * 60 * 1000,
  60 * 60 * 1000,
  4 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
] as const;

export const SETUP_WINDOW_MS = 60 * 60 * 1000;
export const SETUP_IP_LIMIT = 5;
export const STEP_UP_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const STEP_UP_FAILURE_LIMIT = 5;
export const PASSWORD_CHANGE_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const PASSWORD_CHANGE_FAILURE_LIMIT = 5;

export const API_GENERAL_ACCOUNT_LIMIT_PER_MINUTE = 240;
export const API_GENERAL_IP_LIMIT_PER_MINUTE = 60;
export const API_UPLOAD_LIMIT_PER_MINUTE = 20;
export const API_EXPORT_LIMIT_PER_10_MINUTES = 5;

// Plugin proxy rate limits (AD-1192, D-4; DA-14-K02). Fixed window
// 60 seconds, no separate burst (burst = minute limit). On limit:
// 429 + Retry-After 60 seconds, mapped to RuntimeFailure by the
// proxy module (AD-1160 D-4/D-8). The proxy route (POST
// /api/plugins/network/fetch, E4, rank 167, phase gate p3)
// enforces these numbers through the counting helpers in
// middleware/rate-limit.ts; they are the single source of truth
// for the proxy meter.
export const PLUGIN_PROXY_PER_PLUGIN_LIMIT_PER_MINUTE = 60;
export const PLUGIN_PROXY_PER_WORKSPACE_LIMIT_PER_MINUTE = 240;
export const PLUGIN_PROXY_WINDOW_MS = 60 * 1000;
export const PLUGIN_PROXY_RETRY_AFTER_SECONDS = 60;
// Probing bucket (AD-1192, D-4(e)): allowlist/SSRF-rejected
// attempts, tighter than legitimate fetches.
export const PLUGIN_PROXY_PROBING_LIMIT_PER_MINUTE = 10;
// Egress (AD-1192, D-4(f)): bytes per minute. 20 MiB = 10 full-size
// 2 MiB responses; the 4x ratio follows 240/60.
export const PLUGIN_PROXY_EGRESS_PER_PLUGIN_BYTES_PER_MINUTE = 20 * 1024 * 1024;
export const PLUGIN_PROXY_EGRESS_PER_WORKSPACE_BYTES_PER_MINUTE = 80 * 1024 * 1024;

// Agent token values (F2-1 wave G-F2-1d, desain-auth.md
// sections 11.3 and 11.5). Expiry is mandatory. Prod rule
// (decision 10A, 1 Dec 2026): at most 30 days, default 30 days;
// the earlier 90-day default and 365-day maximum no longer
// apply. A token is bound to exactly one workspace and must
// carry at least one path prefix; both are enforced in
// parseCreateAgentTokenBody. At most 5 active tokens per user.
// The scope vocabulary is final and non-hierarchical; there is
// no delete, secret, account, token-management, session, or
// audit scope. The F2-2 decision 4 addition deepsearch.write
// (wave G-F2-2f) is a separate non-hierarchical scope: it
// grants creating Deep Search jobs only and implies no read
// scope. Cumulative Exa spend per token is capped at 5 USD
// (decimal string, 4 places, same units as cost_exa_usd);
// the per-job ceiling stays 0.15 USD (validation.ts).
export const AGENT_TOKEN_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const AGENT_TOKEN_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const AGENT_TOKEN_NAME_MAX_LENGTH = 128;
export const AGENT_TOKEN_MAX_ACTIVE_PER_USER = 5;
export const AGENT_TOKEN_MAX_EXA_SPEND_USD = '5.0000';

export const AGENT_TOKEN_SCOPES = [
  'workspace.read',
  'workspace.write',
  'notes.read',
  'notes.write',
  'notes.append',
  'files.read',
  'files.write',
  'search.read',
  'deepsearch.write',
] as const;

export type AgentTokenScope = (typeof AGENT_TOKEN_SCOPES)[number];

export function isAgentTokenScope(value: unknown): value is AgentTokenScope {
  return typeof value === 'string' && (AGENT_TOKEN_SCOPES as readonly string[]).includes(value);
}

// Audit event types written by the auth core (desain-auth.md section
// 12.1). The V3-02 types (TOTP enrollment, reset, admin) are listed
// here as well, so their writers use the union instead of casts
// (DA-02-K09).
export const AUDIT_EVENT_TYPES = {
  installationCompleted: 'installation_completed',
  installationFailed: 'installation_failed',
  loginSucceeded: 'login_succeeded',
  loginFailed: 'login_failed',
  loginLocked: 'login_locked',
  logout: 'logout',
  logoutAll: 'logout_all',
  sessionRevoked: 'session_revoked',
  passwordChanged: 'password_changed',
  passwordChangeFailed: 'password_change_failed',
  passwordResetRequested: 'password_reset_requested',
  passwordResetCompleted: 'password_reset_completed',
  totpEnrolled: 'totp_enrolled',
  totpDisabled: 'totp_disabled',
  recoveryCodeUsed: 'recovery_code_used',
  recoveryCodesRegenerated: 'recovery_codes_regenerated',
  stepUpSucceeded: 'step_up_succeeded',
  stepUpFailed: 'step_up_failed',
  accountDisabled: 'account_disabled',
  accountRestored: 'account_restored',
  agentTokenCreated: 'agent_token_created',
  agentTokenRevoked: 'agent_token_revoked',
  agentTokenUsed: 'agent_token_used',
  // Plugin proxy log events (AD-1192, D-5(a)): proxy logs live in
  // the existing audit_events table, with new event types for a
  // proxy fetch and an SSRF rejection. A separate table was
  // rejected; no schema change.
  pluginProxyFetch: 'plugin_proxy_fetch',
  pluginProxySsrfRejected: 'plugin_proxy_ssrf_rejected',
  // Plugin host and installation events (AD-1207, desain E1 seksi
  // 6): written by the E1 host-state and import routes (PUT
  // /api/plugins/host-state diffs enablement per plugin; POST
  // /api/plugins/import records installs and validation
  // rejections). The remaining types (uninstalled, rollback,
  // activation confirmed, kill switch changed) are written by the
  // E1 steps that own those routes. Same table, no schema change;
  // retention stays 90 days (purge-expired.ts).
  pluginInstalled: 'plugin_installed',
  pluginUninstalled: 'plugin_uninstalled',
  pluginEnabled: 'plugin_enabled',
  pluginDisabled: 'plugin_disabled',
  pluginRollback: 'plugin_rollback',
  pluginActivationConfirmed: 'plugin_activation_confirmed',
  pluginImportRejected: 'plugin_import_rejected',
  pluginKillSwitchChanged: 'plugin_kill_switch_changed',
  // Plugin storage and workspace note events (E3, AD-1217,
  // desain E3 seksi 2.9 and 3.7 butir 8): written by the
  // storage routes (removed, quota exceeded) and the workspace
  // routes (note and attachment mutations).
  // plugin_storage_set is deliberately NOT audited per call
  // (volume); a storage value never enters audit metadata.
  pluginStorageRemoved: 'plugin_storage_removed',
  pluginStorageQuotaExceeded: 'plugin_storage_quota_exceeded',
  pluginNoteWritten: 'plugin_note_written',
  pluginNoteCreated: 'plugin_note_created',
  pluginNoteDeleted: 'plugin_note_deleted',
  pluginNoteMoved: 'plugin_note_moved',
  pluginAttachmentCreated: 'plugin_attachment_created',
} as const;

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[keyof typeof AUDIT_EVENT_TYPES];
