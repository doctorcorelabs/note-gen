// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Behavior specs for the plugin_network_fetch backend handler
// (E4, desain E4 seksi 3.5): the handler forwards the routed
// POST request with the CSRF header and the broker arguments as
// the JSON body, unwraps the canonical success envelope, and
// returns data as a PluginNetworkResponse. No test sends real
// HTTP.
//
// Run: `pnpm vitest run --project unit src/lib/platform/invoke/plugin-network-fetch-handler.spec.ts`
// from the repo root.
//
// What is pinned here: the request shape (POST, same-origin
// credentials, CSRF header, JSON body with pluginId +
// workspaceId + url + method + headers + body + timeoutMs), the
// success payload (the handler returns data, not the envelope),
// the handler timeout (timeoutMs + 5 seconds, cap 35 seconds),
// the response-shape validation, and the coded-error contract
// (E4-OPEN-1, desain E4 seksi 3.4): every failure the handler
// throws carries the server envelope code as a `.code` property
// as well as in the '(CODE): message' pattern, because the E3
// pattern alone does not survive the web invoke adapter. The
// adapter-level path is pinned at the bottom: WebInvokeAdapter +
// registered handler + stub fetch, including the negative control
// that an uncoded handler error still becomes backend_error.

import { describe, expect, it, vi } from "vitest";
import { createHandlerRegistry } from "./handlers";
import { createPluginNetworkFetchHandler, networkFetchHandlerTimeoutMs } from "./plugin-network-fetch-handler";
import type { InvokeHandlerContext } from "./handlers";
import { createWebInvokeAdapter } from "./web";

function networkContext(timeoutMs = 15_000): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_network_fetch",
      method: "POST",
      path: "/api/plugins/network/fetch",
      group: "plugins",
      phase: "3b",
    },
    args: {
      pluginId: "com.example.wordcount",
      workspaceId: "ws-0123456789abcdef",
      url: "https://api.example.com/v1/notes",
      method: "GET",
      headers: { accept: "application/json" },
      timeoutMs,
    },
    request: {
      method: "POST",
      path: "/api/plugins/network/fetch",
      query: {},
      body: {
        pluginId: "com.example.wordcount",
        workspaceId: "ws-0123456789abcdef",
        url: "https://api.example.com/v1/notes",
        method: "GET",
        headers: { accept: "application/json" },
        timeoutMs,
      },
    },
  };
}

function jsonResponse(status: number, responseBody: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => responseBody,
  } as Response;
}

function errorOf(error: unknown): { code?: unknown; message: string } {
  const code = (error as { code?: unknown })?.code;
  const message = error instanceof Error ? error.message : String(error);
  return { code, message };
}

describe("createPluginNetworkFetchHandler", () => {
  it("posts the broker arguments as JSON with the CSRF header and returns the proxy data", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: {
          url: "https://api.example.com/v1/notes",
          status: 200,
          headers: { "content-type": "application/json" },
          body: '{"notes":[]}',
        },
      }),
    );
    const handler = createPluginNetworkFetchHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    await expect(handler(networkContext())).resolves.toEqual({
      url: "https://api.example.com/v1/notes",
      status: 200,
      headers: { "content-type": "application/json" },
      body: '{"notes":[]}',
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/network/fetch");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(JSON.parse(String(init.body))).toEqual({
      pluginId: "com.example.wordcount",
      workspaceId: "ws-0123456789abcdef",
      url: "https://api.example.com/v1/notes",
      method: "GET",
      headers: { accept: "application/json" },
      timeoutMs: 15_000,
    });
  });

  it("throws a coded error carrying the server code on a 403 ssrf_rejected envelope", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(403, {
        ok: false,
        error: {
          code: "ssrf_rejected",
          message: "The resolved address is not a global unicast address.",
          requestId: "req-1",
          retryable: false,
          details: { reason: "non_global_address" },
        },
      }),
    );
    const handler = createPluginNetworkFetchHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    let caught: unknown;
    try {
      await handler(networkContext());
    } catch (error) {
      caught = error;
    }
    const { code, message } = errorOf(caught);
    expect(code).toBe("ssrf_rejected");
    expect(message).toBe(
      "Plugin network fetch failed (ssrf_rejected): The resolved address is not a global unicast address.",
    );
  });

  it("throws a coded error carrying the server code on a 502 upstream_too_large envelope", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(502, {
        ok: false,
        error: {
          code: "upstream_too_large",
          message: "The upstream response exceeds 2 MiB.",
          requestId: "req-2",
          retryable: false,
          details: {},
        },
      }),
    );
    const handler = createPluginNetworkFetchHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    let caught: unknown;
    try {
      await handler(networkContext());
    } catch (error) {
      caught = error;
    }
    const { code, message } = errorOf(caught);
    expect(code).toBe("upstream_too_large");
    expect(message).toBe(
      "Plugin network fetch failed (upstream_too_large): The upstream response exceeds 2 MiB.",
    );
  });

  it("throws a coded http_<status> error when the error body is not valid JSON", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error("not json");
      },
    }) as unknown as Response);
    const handler = createPluginNetworkFetchHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    let caught: unknown;
    try {
      await handler(networkContext());
    } catch (error) {
      caught = error;
    }
    const { code, message } = errorOf(caught);
    expect(code).toBe("http_502");
    expect(message).toBe(
      "Plugin network fetch failed (http_502): Plugin network response is not valid.",
    );
  });

  it("throws a coded invalid_response error when the success data has the wrong shape", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: {
          url: "https://api.example.com/v1/notes",
          status: "200",
          headers: { "content-type": "application/json" },
          body: '{"notes":[]}',
        },
      }),
    );
    const handler = createPluginNetworkFetchHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    let caught: unknown;
    try {
      await handler(networkContext());
    } catch (error) {
      caught = error;
    }
    const { code, message } = errorOf(caught);
    expect(code).toBe("invalid_response");
    expect(message).toBe("Plugin network response is not valid.");
  });

  it("computes the handler timeout as timeoutMs + 5 seconds, capped at 35 seconds", () => {
    expect(networkFetchHandlerTimeoutMs(undefined)).toBe(20_000)
    expect(networkFetchHandlerTimeoutMs(1_000)).toBe(6_000)
    expect(networkFetchHandlerTimeoutMs(15_000)).toBe(20_000)
    expect(networkFetchHandlerTimeoutMs(30_000)).toBe(35_000)
    expect(networkFetchHandlerTimeoutMs(60_000)).toBe(35_000)
  })

  it("aborts a hanging fetch at timeoutMs + 5 seconds with a coded timeout error (E4-36)", async () => {
    // Real timers: AbortSignal.timeout is not driven by vitest
    // fake timers in this environment, so the abort is observed
    // in real time with timeoutMs 1000 (handler timeout 6000).
    // A fetch hanging 31 seconds at timeoutMs 30000 must not
    // fail the handler before 35 seconds: that bound is the
    // arithmetic pinned above (30000 -> 35000), and this test
    // pins the abort wiring itself at the small end.
    const fetchImpl = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        }),
    );
    const handler = createPluginNetworkFetchHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    let settled = false;
    const promise = handler(networkContext(1_000)).then(
      (value) => {
        settled = true;
        return value;
      },
      (error: unknown) => {
        settled = true;
        throw error;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(settled).toBe(false);
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(settled).toBe(true);
    const { code, message } = errorOf(caught);
    expect(code).toBe("timeout");
    expect(message).toBe(
      "Plugin network fetch failed (timeout): The plugin network request timed out.",
    );
  }, 15_000)
});

describe("plugin_network_fetch through the web invoke adapter", () => {
  it("delivers the coded handler error unchanged, code and message intact (E4-OPEN-1)", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(403, {
        ok: false,
        error: {
          code: "ssrf_rejected",
          message: "The resolved address is not a global unicast address.",
          requestId: "req-1",
          retryable: false,
          details: { reason: "non_global_address" },
        },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_network_fetch",
      createPluginNetworkFetchHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    let caught: unknown;
    try {
      await adapter.invoke("plugin_network_fetch", {
        pluginId: "com.example.wordcount",
        workspaceId: "ws-0123456789abcdef",
        url: "https://api.example.com/v1/notes",
        method: "GET",
        headers: { accept: "application/json" },
        timeoutMs: 15_000,
      });
    } catch (error) {
      caught = error;
    }
    const { code, message } = errorOf(caught);
    expect(code).toBe("ssrf_rejected");
    expect(message).toBe(
      "Plugin network fetch failed (ssrf_rejected): The resolved address is not a global unicast address.",
    );
  });

  it("still turns an uncoded handler error into backend_error", async () => {
    const registry = createHandlerRegistry();
    registry.register("plugin_network_fetch", async () => {
      throw new Error("boom");
    });
    const adapter = createWebInvokeAdapter(registry);
    let caught: unknown;
    try {
      await adapter.invoke("plugin_network_fetch", {
        pluginId: "com.example.wordcount",
        workspaceId: "ws-0123456789abcdef",
        url: "https://api.example.com/v1/notes",
        method: "GET",
        headers: {},
        timeoutMs: 15_000,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: unknown })?.code).toBe("backend_error");
    expect(caught instanceof Error ? caught.message : "").toContain("Backend handler failed.");
  });
});
