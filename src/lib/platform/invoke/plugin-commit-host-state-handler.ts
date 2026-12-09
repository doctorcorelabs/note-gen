// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_commit_host_state (AD-1207, desain E1
 * seksi 5 endpoint 2): forwards the routed request to PUT
 * /api/plugins/host-state and returns the committed slice
 * { revision, state }.
 *
 * The workspace selector travels as the workspaceId query
 * (desain E1 seksi 2.6 butir i) and the body is exactly
 * { expectedRevision, nextState } with nextState the full client
 * V1 document. The adapter only turns arguments into a query
 * string for GET requests (web.ts buildTransportRequest); for a
 * PUT it carries every argument in the JSON body. This handler
 * therefore relocates a workspaceId argument from the body to
 * the query string and forwards the remaining body unchanged, so
 * the server still sees the frozen body shape and the selector
 * in the query. When the caller already supplies the selector
 * as a routed query (direct handler use), it is forwarded as-is.
 *
 * The handler owns the HTTP call, forwards the routed method/path/
 * query/body, and unwraps the canonical envelope, following the
 * plugin_read_host_state handler (same 30 second timeout, CSRF
 * header, plain-Error propagation). It performs no validation
 * itself: the server rejects a missing, empty, or over-128-
 * character workspaceId with 400 validation_failed, a stale
 * expectedRevision with 409 revision_conflict, an enabling
 * change while the phase is off with 403 plugin_phase_off, and
 * a non-disable-only PUT while the kill switch is active with
 * 503 plugin_disabled. A failure throws a plain Error carrying
 * the server envelope code and message, which the adapter turns
 * into a generic backend_error; the client call (backend.ts
 * commitPluginHostState) rethrows that unchanged.
 */

export interface PluginCommitHostStateResult {
  revision: number;
  /** Per-workspace slice: map of plugin id to PluginWorkspaceState. */
  state: Record<string, unknown>;
}

export interface PluginCommitHostStateHandlerDeps {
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
const COMMIT_HOST_STATE_REQUEST_TIMEOUT_MS = 30000;

export function createCommitPluginHostStateHandler(
  deps: PluginCommitHostStateHandlerDeps = {},
): InvokeHandler {
  return async (context) => {
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const token = deps.getCsrfToken ? await deps.getCsrfToken() : undefined;
    // Selector relocation (see the header): a workspaceId argument
    // arrives in the JSON body for a PUT; move it to the query and
    // keep the forwarded body exactly { expectedRevision,
    // nextState }. A routed query, when present, wins.
    const query: Record<string, string> = { ...context.request.query };
    let body: unknown = context.request.body;
    if (query["workspaceId"] === undefined && isRecord(body)) {
      const workspaceId = body["workspaceId"];
      if (typeof workspaceId === "string") {
        query["workspaceId"] = workspaceId;
        const rest: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(body)) {
          if (key !== "workspaceId") {
            rest[key] = value;
          }
        }
        body = rest;
      }
    }
    const queryString = new URLSearchParams(query).toString();
    const url = queryString ? `${context.request.path}?${queryString}` : context.request.path;
    const response = await fetchImpl(url, {
      method: context.request.method,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { "X-CSRF-Token": token } : {}),
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(COMMIT_HOST_STATE_REQUEST_TIMEOUT_MS),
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
          : "Plugin host state commit failed.";
      throw new Error(`Plugin host state commit failed (${code}): ${message}`);
    }
    return envelope.data as PluginCommitHostStateResult;
  };
}
