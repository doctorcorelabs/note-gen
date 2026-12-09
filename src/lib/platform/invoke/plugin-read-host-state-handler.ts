// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_read_host_state (AD-1207, desain E1
 * seksi 5 endpoint 1): forwards the routed request to GET
 * /api/plugins/host-state and returns the per-workspace slice
 * { revision, state, killSwitchActive, phase }. The workspace
 * selector travels as the workspaceId query, built from the routed
 * query the adapter resolved from the caller arguments (desain E1
 * seksi 2.6 butir i).
 *
 * The handler owns the HTTP call, forwards the routed method/path/
 * query, and unwraps the canonical envelope, following the
 * list_workspace_trash handler (GET: no body, no Content-Type).
 * It performs no validation itself: the server rejects a missing,
 * empty, or over-128-character workspaceId with 400
 * validation_failed, and answers revision 0 with an empty state
 * map when no row exists yet. A failure throws a plain Error
 * carrying the server envelope code and message, which the
 * adapter turns into a generic backend_error; the client call
 * (backend.ts readPluginHostState) rethrows that unchanged.
 */

export interface PluginHostStateResult {
  revision: number;
  /** Per-workspace slice: map of plugin id to PluginWorkspaceState. */
  state: Record<string, unknown>;
  killSwitchActive: boolean;
  phase: string;
}

export interface PluginHostStateHandlerDeps {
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
const READ_HOST_STATE_REQUEST_TIMEOUT_MS = 30000;

export function createReadPluginHostStateHandler(
  deps: PluginHostStateHandlerDeps = {},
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
      signal: AbortSignal.timeout(READ_HOST_STATE_REQUEST_TIMEOUT_MS),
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
          : "Plugin host state request failed.";
      throw new Error(`Plugin host state request failed (${code}): ${message}`);
    }
    return envelope.data as PluginHostStateResult;
  };
}
