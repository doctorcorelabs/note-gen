// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import { capabilityError } from "../errors";
import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_validate_package (AD-1193): forwards
 * the routed request to POST /api/plugins/validate-package and
 * returns the validated totals { totalUncompressedBytes,
 * entryCount }. This is the transport half of AD-1193 D-1: JSON
 * through the invoke router, carrying the entry listing the
 * browser extracted (AD-1166 D-2), never ZIP bytes.
 *
 * The handler owns the HTTP call, forwards the routed method/path/
 * body, and unwraps the canonical envelope, following the
 * move_paths_to_trash handler. It performs no validation itself:
 * the server parses the exact body shape and enforces the F8
 * section 8.2 limits, and the server error kind travels back in
 * the envelope (validation_failed with details.pluginError
 * 'InvalidManifest', payload_too_large with 'QuotaExceeded').
 *
 * Error kind round-trip: when the server reports a pluginError
 * kind, the handler throws a PlatformCapabilityError whose reason
 * is exactly that kind. The adapter rethrows a
 * PlatformCapabilityError unchanged, so the client call
 * (package-validation-endpoint.ts) can map the reason back to the
 * PluginError code. A failure without a reported kind throws a
 * plain Error instead, which the adapter turns into a generic
 * backend_error; the client rethrows that unchanged.
 */

export interface ValidatePluginPackageResult {
  totalUncompressedBytes: number;
  entryCount: number;
}

export interface ValidatePluginPackageHandlerDeps {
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
const VALIDATE_PACKAGE_REQUEST_TIMEOUT_MS = 30000;

export function createValidatePluginPackageHandler(
  deps: ValidatePluginPackageHandlerDeps = {},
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
      signal: AbortSignal.timeout(VALIDATE_PACKAGE_REQUEST_TIMEOUT_MS),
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
          "plugin_validate_package",
          "web",
          kind,
        );
      }
      const code = typeof serverError?.code === "string" ? serverError.code : `http_${response.status}`;
      const message =
        typeof serverError?.message === "string"
          ? serverError.message
          : "Plugin package validation request failed.";
      throw new Error(`Plugin package validation failed (${code}): ${message}`);
    }
    return envelope.data as ValidatePluginPackageResult;
  };
}
