// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_storage_remove (E3, desain E3 seksi
 * 2.6): forwards the routed request to DELETE
 * /api/plugins/{pluginId}/storage/{key} and returns the removal
 * receipt { pluginId, key, removed }.
 *
 * The handler owns the HTTP call, forwards the routed method and
 * path, and unwraps the canonical envelope, following the
 * plugin_read_entry handler (no body, no Content-Type). The
 * pluginId and the composite key travel in the path, exactly as
 * the broker sent them; the server parses and canonicalizes the
 * key, never the handler. A missing key answers
 * { removed: false }, not 404, and this handler returns that
 * shape unchanged. It performs no validation itself: the server
 * rejects a bad composite key with 400 validation_failed, an
 * unknown plugin with 404 not_found, a phase below p2 with 403
 * plugin_phase_off, and a kill-switch delete with 503
 * plugin_disabled. A failure throws a plain Error carrying the
 * server envelope code and message, which the adapter turns
 * into a generic backend_error; the client call (broker.ts
 * storageDelete) rethrows that unchanged.
 */

export interface PluginStorageRemoveResult {
  pluginId: string;
  key: string;
  removed: boolean;
}

export interface PluginStorageRemoveHandlerDeps {
  /** CSRF token provider, same seam as the fs adapter. */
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
const STORAGE_REMOVE_REQUEST_TIMEOUT_MS = 30000;

export function createPluginStorageRemoveHandler(
  deps: PluginStorageRemoveHandlerDeps = {},
): InvokeHandler {
  return async (context) => {
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const token = deps.getCsrfToken ? await deps.getCsrfToken() : undefined;
    const query = new URLSearchParams(context.request.query).toString();
    const url = query ? `${context.request.path}?${query}` : context.request.path;
    const response = await fetchImpl(url, {
      method: context.request.method,
      credentials: "same-origin",
      headers: {
        ...(token ? { "X-CSRF-Token": token } : {}),
      },
      signal: AbortSignal.timeout(STORAGE_REMOVE_REQUEST_TIMEOUT_MS),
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
          : "Plugin storage delete failed.";
      throw new Error(`Plugin storage delete failed (${code}): ${message}`);
    }
    const data = envelope.data;
    if (
      !isRecord(data) ||
      typeof data["pluginId"] !== "string" ||
      typeof data["key"] !== "string" ||
      typeof data["removed"] !== "boolean"
    ) {
      throw new Error("Plugin storage response is not valid.");
    }
    return data as unknown as PluginStorageRemoveResult;
  };
}
