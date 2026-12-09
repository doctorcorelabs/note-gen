// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_storage_set (E3, desain E3 seksi
 * 2.6): forwards the routed request to PUT
 * /api/plugins/{pluginId}/storage/{key} and returns the write
 * receipt { pluginId, key, scope, revision }.
 *
 * The handler owns the HTTP call, forwards the routed method,
 * path, and JSON body, and unwraps the canonical envelope,
 * following the plugin_uninstall handler (timeout 30 seconds,
 * CSRF, envelope unwrap). The body carries { value } (the
 * pluginId and key are path placeholders, so the adapter
 * already excludes them from the body); the key in the
 * response is the canonical form rebuilt by the server, with
 * the opaque client workspace segment replaced by the session
 * workspace UUID. It performs no validation itself: the server
 * rejects a bad composite key with 400 validation_failed, an
 * unknown plugin with 404 not_found, a phase below p2 with 403
 * plugin_phase_off, a kill-switch write with 503
 * plugin_disabled, the 1001st key with 409 key_limit, and a
 * byte-quota breach with 413 payload_too_large. A failure
 * throws a plain Error carrying the server envelope code and
 * message, which the adapter turns into a generic
 * backend_error; the client call (broker.ts storageSet)
 * rethrows that unchanged.
 */

export interface PluginStorageSetResult {
  pluginId: string;
  key: string;
  scope: string;
  revision: number;
}

export interface PluginStorageSetHandlerDeps {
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
const STORAGE_SET_REQUEST_TIMEOUT_MS = 30000;

export function createPluginStorageSetHandler(
  deps: PluginStorageSetHandlerDeps = {},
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
      signal: AbortSignal.timeout(STORAGE_SET_REQUEST_TIMEOUT_MS),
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
          : "Plugin storage write failed.";
      throw new Error(`Plugin storage write failed (${code}): ${message}`);
    }
    const data = envelope.data;
    if (
      !isRecord(data) ||
      typeof data["pluginId"] !== "string" ||
      typeof data["key"] !== "string" ||
      typeof data["scope"] !== "string" ||
      typeof data["revision"] !== "number"
    ) {
      throw new Error("Plugin storage response is not valid.");
    }
    return data as unknown as PluginStorageSetResult;
  };
}
