// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_write_workspace_note (E3, desain E3
 * seksi 3.5 and 3.7): forwards the routed request to PUT
 * /api/plugins/workspace/notes and returns the write result
 * { path, revision, created }. The broker adds workspaceId
 * (from its current-workspace snapshot) and pluginId to the
 * arguments; the web adapter carries them as the JSON body, and
 * the server requires both. workspaceRoot travels as an argument
 * too but the server ignores it entirely; this handler forwards
 * the routed body unchanged so the argument shape the broker
 * sends is preserved.
 *
 * The handler owns the HTTP call, forwards the routed method/path/
 * body, and unwraps the canonical envelope, following the
 * plugin_commit_host_state handler (mutation: JSON body with
 * Content-Type). The server revision is a string and is returned
 * as-is (desain E3 seksi 3.5 butir 6). It performs no validation
 * itself: the server rejects a bad path or an over-2-MiB content
 * with 400/413, a missing note (when create is false) with 404
 * not_found, a stale expectedRevision with 409 revision_conflict,
 * a missing permission with 403 forbidden, a phase-below-p2 call
 * with 403 plugin_phase_off, and a kill-switch call with 503
 * plugin_disabled. A failure throws a plain Error carrying the
 * server envelope code and message, which the adapter turns into
 * a generic backend_error.
 */

export interface PluginWriteWorkspaceNoteHandlerDeps {
  /** CSRF token provider, same seam as the fs adapter. */
  getCsrfToken?: () =>
    | string
    | null
    | undefined
    | Promise<string | null | undefined>;
  /** Fetch implementation. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export interface PluginWriteWorkspaceNoteResult {
  path: string;
  revision: string;
  created: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Same request timeout as the trash handlers, so a hung request
// cannot stall the caller forever.
const WRITE_WORKSPACE_NOTE_REQUEST_TIMEOUT_MS = 30000;

export function createWritePluginWorkspaceNoteHandler(
  deps: PluginWriteWorkspaceNoteHandlerDeps = {},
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
        "Content-Type": "application/json",
        ...(token ? { "X-CSRF-Token": token } : {}),
      },
      body: JSON.stringify(context.request.body ?? {}),
      signal: AbortSignal.timeout(WRITE_WORKSPACE_NOTE_REQUEST_TIMEOUT_MS),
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
          : "Plugin write workspace note request failed.";
      throw new Error(`Plugin write workspace note request failed (${code}): ${message}`);
    }
    const data = envelope.data;
    if (
      !isRecord(data) ||
      typeof data["path"] !== "string" ||
      typeof data["revision"] !== "string" ||
      typeof data["created"] !== "boolean"
    ) {
      throw new Error("Plugin write workspace note response is not valid.");
    }
    return data as unknown as PluginWriteWorkspaceNoteResult;
  };
}
