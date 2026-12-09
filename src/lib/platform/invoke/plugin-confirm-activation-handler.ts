// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_confirm_activation (AD-1207, desain
 * E1 seksi 5 endpoint 6): forwards the routed request to POST
 * /api/plugins/{pluginId}/confirm-activation and returns the
 * confirmed identity { pluginId, version, contentHash } after
 * the server promotes the staged package into the installed row.
 *
 * The handler owns the HTTP call, forwards the routed method/path/
 * body, and unwraps the canonical envelope, following the
 * plugin-validate-package handler (timeout 30 seconds, CSRF,
 * envelope unwrap). It performs no validation itself: the server
 * answers 404 not_found for an unknown plugin, 409
 * revision_conflict with details.reason 'no_pending_activation'
 * when no update is pending or 'hash_mismatch' when the pending
 * version or content hash does not match the body, and 503
 * plugin_disabled while the kill switch is active. A failure
 * throws a plain Error carrying the server envelope code and
 * message, which the adapter turns into a generic backend_error;
 * the client call (backend.ts confirmPluginPackageActivation)
 * rethrows that unchanged.
 */

export interface PluginConfirmActivationResult {
  pluginId: string;
  version: string;
  contentHash: string;
}

export interface PluginConfirmActivationHandlerDeps {
  /** CSRF token provider for the mutation, same seam as the fs adapter. */
  getCsrfToken?: () =>
    | string
    | null
    | undefined
    | Promise<string | null | undefined>;
  /** Fetch implementation. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Same request timeout as the trash handlers, so a hung request
// cannot stall the caller forever.
const CONFIRM_ACTIVATION_REQUEST_TIMEOUT_MS = 30000;

export function createConfirmPluginActivationHandler(
  deps: PluginConfirmActivationHandlerDeps = {},
): InvokeHandler {
  return async (context) => {
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const token = deps.getCsrfToken ? await deps.getCsrfToken() : undefined;
    const response = await fetchImpl(context.request.path, {
      method: context.request.method,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { "X-CSRF-Token": token } : {}),
      },
      body: JSON.stringify(context.request.body ?? {}),
      signal: AbortSignal.timeout(CONFIRM_ACTIVATION_REQUEST_TIMEOUT_MS),
    });
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    const envelope = isRecord(parsed) ? parsed : null;
    if (!response.ok || envelope?.ok !== true) {
      const serverError = isRecord(envelope?.error) ? envelope.error : null;
      const code = typeof serverError?.code === "string" ? serverError.code : `http_${response.status}`;
      const message =
        typeof serverError?.message === "string"
          ? serverError.message
          : "Plugin activation confirmation request failed.";
      throw new Error(`Plugin activation confirmation request failed (${code}): ${message}`);
    }
    return envelope.data as PluginConfirmActivationResult;
  };
}
