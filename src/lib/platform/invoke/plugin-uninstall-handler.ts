// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_uninstall (AD-1207, desain E1 seksi
 * 5 endpoint 7): forwards the routed request to DELETE
 * /api/plugins/{pluginId} and returns { pluginId, removedData }.
 *
 * The handler owns the HTTP call, forwards the routed method/path/
 * body, and unwraps the canonical envelope, following the
 * plugin-validate-package handler (timeout 30 seconds, CSRF,
 * envelope unwrap). The body carries { removeData } (default
 * false on the server when absent). It performs no validation
 * itself: the server answers 404 not_found for an unknown plugin
 * and 503 plugin_disabled while the kill switch is active. A
 * failure throws a plain Error carrying the server envelope code
 * and message, which the adapter turns into a generic
 * backend_error; the client call (backend.ts
 * uninstallPluginPackage) rethrows that unchanged.
 */

export interface PluginUninstallResult {
  pluginId: string;
  removedData: boolean;
}

export interface PluginUninstallHandlerDeps {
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
const UNINSTALL_PLUGIN_REQUEST_TIMEOUT_MS = 30000;

export function createUninstallPluginHandler(
  deps: PluginUninstallHandlerDeps = {},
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
      signal: AbortSignal.timeout(UNINSTALL_PLUGIN_REQUEST_TIMEOUT_MS),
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
          : "Plugin uninstall request failed.";
      throw new Error(`Plugin uninstall request failed (${code}): ${message}`);
    }
    return envelope.data as PluginUninstallResult;
  };
}
