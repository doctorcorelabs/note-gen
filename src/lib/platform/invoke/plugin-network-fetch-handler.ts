// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

import type { InvokeHandler } from "./handlers";

/**
 * Backend handler for plugin_network_fetch (E4, desain E4 seksi
 * 3.5): forwards the routed request to POST
 * /api/plugins/network/fetch and returns the proxy response
 * { url, status, headers, body }.
 *
 * The handler owns the HTTP call, forwards the routed method and
 * path, and unwraps the canonical envelope, following the
 * plugin_storage_set handler (timeout, CSRF, envelope unwrap).
 * The body carries { pluginId, workspaceId, url, method, headers,
 * body, timeoutMs } exactly as the broker sent them; the server
 * validates and enforces them, never the handler. It performs no
 * URL validation, no origin allowlist check, and adds or removes
 * no header: authorization and SSRF are the server's, and a
 * second allowlist here would be a second source of truth that
 * diverges. It never logs a URL, header, or body.
 *
 * Timeout (one recorded deviation from the 30-second E3 pattern):
 * the handler aborts at timeoutMs + 5 seconds, capped at 35
 * seconds. A fixed 30-second handler timeout would fail a legal
 * 30-second broker fetch before the server could answer its own
 * timeout; the 5-second margin lets the server answer first, and
 * the 35-second cap keeps the handler from hanging without a
 * bound. A handler abort is reported as a coded 'timeout' error
 * so the broker maps it to PluginError Timeout (desain E4 seksi
 * 3.4).
 *
 * Coded errors (E4-OPEN-1, desain E4 seksi 3.4): every failure
 * this handler throws is a plain Error that also carries the
 * server envelope code as a `.code` property. The E3 pattern
 * (code only inside the message) does NOT survive the web invoke
 * adapter, which replaces an uncoded handler error with a generic
 * backend_error and drops both code and message; the broker
 * mapping table would then collapse to RuntimeFailure for every
 * failure. The adapter passes coded errors through unchanged
 * (web.ts), so the code reaches fetchNetwork intact. The message
 * keeps the E3 '(CODE): message' pattern as well, so the broker
 * can also read the code from the message.
 */

export interface PluginNetworkFetchResult {
  url: string;
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}

export interface PluginNetworkFetchHandlerDeps {
  /** CSRF token provider, same seam as the fs adapter. */
  getCsrfToken?: () =>
    | string
    | null
    | undefined
    | Promise<string | null | undefined>;
  /** Fetch implementation. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export type CodedHandlerError = Error & { code: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isValidNetworkResponse(data: unknown): data is PluginNetworkFetchResult {
  if (!isRecord(data)) return false;
  if (typeof data["url"] !== "string") return false;
  if (typeof data["status"] !== "number" || !Number.isInteger(data["status"]) || data["status"] < 100 || data["status"] > 599) return false;
  if (!isRecord(data["headers"])) return false;
  for (const value of Object.values(data["headers"])) {
    if (typeof value !== "string") return false;
  }
  return typeof data["body"] === "string";
}

/** Handler timeout arithmetic (desain E4 seksi 3.5 butir 3):
 * broker timeoutMs + 5 seconds, capped at 35 seconds. A fixed
 * 30-second handler timeout would fail a legal 30-second broker
 * fetch before the server could answer its own timeout; the
 * 5-second margin lets the server answer first, and the cap
 * keeps the handler from hanging without a bound. Pure so the
 * values (including the 35-second cap) are pinned without
 * waiting 35 real seconds. */
export function networkFetchHandlerTimeoutMs(timeoutMs?: unknown): number {
  const requested =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? timeoutMs : 15_000;
  return Math.min(35_000, requested + 5_000);
}

/** Throw a plain Error carrying the code both as a `.code`
 * property (survives the web invoke adapter) and in the message
 * (the E3 '(CODE): message' pattern the broker also parses). */
function throwCodedError(code: string, message: string): never {
  const error = new Error(message) as CodedHandlerError;
  error.code = code;
  throw error;
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return (
    typeof error === "object"
    && error !== null
    && (error as { name?: unknown }).name === "AbortError"
  );
}

export function createPluginNetworkFetchHandler(
  deps: PluginNetworkFetchHandlerDeps = {},
): InvokeHandler {
  return async (context) => {
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const token = deps.getCsrfToken ? await deps.getCsrfToken() : undefined;
    const args = context.args;
    // Handler timeout: broker timeoutMs + 5 seconds, capped at 35
    // seconds (desain E4 seksi 3.5 butir 3).
    const handlerTimeoutMs = networkFetchHandlerTimeoutMs(args["timeoutMs"]);
    const signal = AbortSignal.timeout(handlerTimeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(context.request.path, {
        method: context.request.method,
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { "X-CSRF-Token": token } : {}),
        },
        body: JSON.stringify(context.request.body ?? {}),
        signal,
      });
    } catch (error) {
      if (isAbortError(error, signal)) {
        throwCodedError(
          "timeout",
          "Plugin network fetch failed (timeout): The plugin network request timed out.",
        );
      }
      throw error;
    }
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    const envelope = isRecord(parsed) ? parsed : null;
    if (!response.ok || envelope?.ok !== true) {
      if (envelope === null) {
        throwCodedError(
          `http_${response.status}`,
          `Plugin network fetch failed (http_${response.status}): Plugin network response is not valid.`,
        );
      }
      const serverError = isRecord(envelope?.error) ? envelope.error : null;
      const code = typeof serverError?.code === "string" ? serverError.code : `http_${response.status}`;
      const message =
        typeof serverError?.message === "string"
          ? serverError.message
          : "Plugin network fetch failed.";
      throwCodedError(code, `Plugin network fetch failed (${code}): ${message}`);
    }
    const data = envelope.data;
    if (!isValidNetworkResponse(data)) {
      throwCodedError(
        "invalid_response",
        "Plugin network response is not valid.",
      );
    }
    return data as PluginNetworkFetchResult;
  };
}
