// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_open_or_create_note (E3, desain E3
 * seksi 3.5 and 3.7): forwards the routed request to POST
 * /api/plugins/workspace/notes/open-or-create and returns the
 * open-or-create result { status, path }. The broker adds
 * workspaceId (from its current-workspace snapshot) and
 * pluginId to the arguments; the web adapter carries them as
 * the JSON body, and the server requires both (the workspaceId
 * is only the host-state lookup key, the pluginId selects the
 * permission slice). workspaceRoot travels as an argument too
 * but the server ignores it entirely; this handler forwards
 * the routed body unchanged so the argument shape the broker
 * sends is preserved.
 *
 * The handler owns the HTTP call, forwards the routed method/path/
 * body, and unwraps the canonical envelope, following the
 * plugin_commit_host_state handler (mutation: JSON body with
 * Content-Type). The server answers { status: 'created' |
 * 'opened-existing', path }; this handler returns data after
 * checking its shape. It performs no validation itself: the
 * server rejects a bad path or an over-2-MiB initial content
 * with 400/413, a missing permission with 403 forbidden, a
 * phase-below-p2 call with 403 plugin_phase_off, and a
 * kill-switch call with 503 plugin_disabled. A failure throws a
 * plain Error carrying the server envelope code and message,
 * which the adapter turns into a generic backend_error.
 */

export interface PluginOpenOrCreateNoteHandlerDeps {
  /** CSRF token provider, same seam as the fs adapter. */
  getCsrfToken?: () =>
    | string
    | null
    | undefined
    | Promise<string | null | undefined>;
  /** Fetch implementation. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export interface PluginOpenOrCreateNoteResult {
  status: "created" | "opened-existing";
  path: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Same request timeout as the trash handlers, so a hung request
// cannot stall the caller forever.
const OPEN_OR_CREATE_NOTE_REQUEST_TIMEOUT_MS = 30000;

export function createOpenOrCreatePluginNoteHandler(
  deps: PluginOpenOrCreateNoteHandlerDeps = {},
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
      signal: AbortSignal.timeout(OPEN_OR_CREATE_NOTE_REQUEST_TIMEOUT_MS),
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
          : "Plugin open-or-create note request failed.";
      throw new Error(`Plugin open-or-create note request failed (${code}): ${message}`);
    }
    const data = envelope.data;
    if (
      !isRecord(data) ||
      (data["status"] !== "created" && data["status"] !== "opened-existing") ||
      typeof data["path"] !== "string"
    ) {
      throw new Error("Plugin open-or-create note response is not valid.");
    }
    return data as unknown as PluginOpenOrCreateNoteResult;
  };
}
