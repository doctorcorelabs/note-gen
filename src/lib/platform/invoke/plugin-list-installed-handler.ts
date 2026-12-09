// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_list_installed (AD-1207, desain E1
 * seksi 5 endpoint 3): forwards the routed request to GET
 * /api/plugins/installed and returns the installed list
 * { plugins: [{ pluginId, version, contentHash, source, manifest,
 * installedAt, pendingActivation, previousVersion }] }.
 *
 * The handler owns the HTTP call, forwards the routed method/path,
 * and unwraps the canonical envelope, following the
 * list_workspace_trash handler (GET: no body, no Content-Type).
 * It performs no validation itself: the server filters by the
 * user_id of the principal and never returns entry_source here
 * (desain E1 seksi 5 butir 4). A failure throws a plain Error
 * carrying the server envelope code and message, which the
 * adapter turns into a generic backend_error; the client call
 * (backend.ts listInstalledPluginPackages) rethrows that
 * unchanged.
 */

export interface InstalledPluginSummary {
  pluginId: string;
  version: string;
  contentHash: string;
  source: string;
  manifest: Record<string, unknown>;
  /** Epoch milliseconds (server timestamptz mapped to the API). */
  installedAt: number;
  pendingActivation: Record<string, unknown> | null;
  // N5 (desain E3 seksi 5.1 butir a): the server already sends
  // this field (GET /api/plugins/installed, previousVersion:
  // row.previousVersion ?? null). Null means no retained previous
  // version, so there is nothing to roll back to; the backend
  // mapper turns null into undefined (InstalledPlugin keeps the
  // field optional, internal-types.ts).
  previousVersion: string | null;
}

export interface ListInstalledPluginsResult {
  plugins: InstalledPluginSummary[];
}

export interface PluginListInstalledHandlerDeps {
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
const LIST_INSTALLED_REQUEST_TIMEOUT_MS = 30000;

export function createListInstalledPluginsHandler(
  deps: PluginListInstalledHandlerDeps = {},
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
      signal: AbortSignal.timeout(LIST_INSTALLED_REQUEST_TIMEOUT_MS),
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
          : "Plugin installed list request failed.";
      throw new Error(`Plugin installed list request failed (${code}): ${message}`);
    }
    return envelope.data as ListInstalledPluginsResult;
  };
}
