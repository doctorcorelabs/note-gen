// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_read_resource (E3, desain E3 seksi
 * 3.4): forwards the routed request to GET
 * /api/plugins/{pluginId}/resources and returns the resource
 * base64 as a string. The path, expectedVersion, and
 * expectedContentHash guards travel as the query, built from
 * the routed query the adapter resolved from the caller
 * arguments (desain E3 seksi 3.4); the web adapter turns GET
 * arguments into the query string, so the existing backend.ts
 * readPluginResource call needs no change.
 *
 * The handler owns the HTTP call, forwards the routed method/path/
 * query, and unwraps the canonical envelope, following the
 * plugin_read_entry handler (GET: no body, no Content-Type).
 * The server answers { base64 }; this handler returns
 * data.base64 after checking its shape, so the invoke-layer
 * contract stays Promise<string>, the same string the Tauri
 * command returns on desktop (backend.ts decodes it to a
 * Uint8Array). It performs no validation itself: the server
 * rejects a missing guard with 400 validation_failed, an
 * unknown path with 404 not_found (resource_not_found), an
 * unknown plugin with 404 not_found, a guard mismatch with 409
 * revision_conflict, a phase-below-p2 read with 403
 * plugin_phase_off, and a kill-switch read with 503
 * plugin_disabled. A failure throws a plain Error carrying the
 * server envelope code and message, which the adapter turns
 * into a generic backend_error; the client call (backend.ts
 * readPluginResource) rethrows that unchanged.
 */

export interface PluginReadResourceHandlerDeps {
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
const READ_RESOURCE_REQUEST_TIMEOUT_MS = 30000;

export function createReadPluginResourceHandler(
  deps: PluginReadResourceHandlerDeps = {},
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
      signal: AbortSignal.timeout(READ_RESOURCE_REQUEST_TIMEOUT_MS),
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
          : "Plugin resource request failed.";
      throw new Error(`Plugin resource request failed (${code}): ${message}`);
    }
    const data = envelope.data;
    if (!isRecord(data) || typeof data["base64"] !== "string") {
      throw new Error("Plugin resource response is not valid.");
    }
    return data["base64"];
  };
}
