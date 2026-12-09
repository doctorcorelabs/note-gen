// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import { capabilityError } from "../errors";
import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_import_local (AD-1207, desain E1
 * seksi 5 endpoint 4): forwards the routed request to POST
 * /api/plugins/import and returns the installed identity
 * { pluginId, version, contentHash }. This is the transport half
 * of the import: JSON through the invoke router, carrying the
 * browser-extracted package ({ entries, archiveBytes, manifest,
 * files }), never ZIP bytes and never multipart.
 *
 * The handler owns the HTTP call, forwards the routed method/path/
 * body, and unwraps the canonical envelope, following the
 * plugin_validate_package handler (same 30 second timeout, CSRF
 * header, error kind round-trip). It performs no validation
 * itself: the server re-runs validatePluginPackageEntries, checks
 * the manifest against the permission allowlist, enforces the
 * 5 MiB worker entry limit, and answers 409 when the plugin is
 * already installed with the same version.
 *
 * Error kind round-trip: when the server reports a pluginError
 * kind, the handler throws a PlatformCapabilityError whose reason
 * is exactly that kind. The adapter rethrows a
 * PlatformCapabilityError unchanged, so the client call can map
 * the reason back to the PluginError code. A failure without a
 * reported kind throws a plain Error instead, which the adapter
 * turns into a generic backend_error; the client rethrows that
 * unchanged.
 */

export interface PluginImportLocalResult {
  pluginId: string;
  version: string;
  contentHash: string;
}

export interface PluginImportLocalHandlerDeps {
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
const IMPORT_LOCAL_REQUEST_TIMEOUT_MS = 30000;

export function createImportPluginLocalHandler(
  deps: PluginImportLocalHandlerDeps = {},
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
      signal: AbortSignal.timeout(IMPORT_LOCAL_REQUEST_TIMEOUT_MS),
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
      const kind = isRecord(serverError?.details)
        ? serverError.details["pluginError"]
        : undefined;
      if (kind === "InvalidManifest" || kind === "QuotaExceeded") {
        throw capabilityError(
          "backend_error",
          "invoke",
          "plugin_import_local",
          "web",
          kind,
        );
      }
      const code = typeof serverError?.code === "string" ? serverError.code : `http_${response.status}`;
      const message =
        typeof serverError?.message === "string"
          ? serverError.message
          : "Plugin import request failed.";
      throw new Error(`Plugin import failed (${code}): ${message}`);
    }
    return envelope.data as PluginImportLocalResult;
  };
}
