// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Behavior specs for the plugin_read_entry backend handler (E2,
// desain E2 seksi 1.1 and 2.3): the handler forwards the routed
// GET request with the CSRF header, unwraps the canonical success
// envelope, and returns data.source as a string, so the
// invoke-layer contract stays Promise<string>. No test sends real
// HTTP.
//
// Run: `pnpm vitest run --project unit src/lib/platform/invoke/plugin-read-entry-handler.spec.ts`
// from the repo root.
//
// What is pinned here: the request shape (the pluginId path with
// the expectedVersion and expectedContentHash query), the success
// payload (the handler returns the source string, not the
// envelope object), the malformed-response rejection, and the
// error propagation (the server envelope code and message travel
// in a plain Error). The adapter-level path is pinned at the
// bottom: WebInvokeAdapter + registered handler + stub fetch.

import { describe, expect, it, vi } from "vitest";
import { createHandlerRegistry } from "./handlers";
import { createReadPluginEntryHandler } from "./plugin-read-entry-handler";
import type { InvokeHandlerContext } from "./handlers";
import { createWebInvokeAdapter } from "./web";

const ENTRY_SOURCE = "export function hello() { return 'hello'; }";

function entryContext(): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_read_entry",
      method: "GET",
      path: "/api/plugins/{pluginId}/entry",
      group: "plugins",
      phase: "3b",
    },
    args: {
      pluginId: "hello-plugin",
      expectedVersion: "1.0.0",
      expectedContentHash: "abc123",
    },
    request: {
      method: "GET",
      path: "/api/plugins/hello-plugin/entry",
      query: { expectedVersion: "1.0.0", expectedContentHash: "abc123" },
      body: undefined,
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

describe("createReadPluginEntryHandler", () => {
  it("gets the routed path with the guard query and returns the entry source string", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { source: ENTRY_SOURCE, version: "1.0.0", contentHash: "abc123" },
      }),
    );
    const handler = createReadPluginEntryHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    await expect(handler(entryContext())).resolves.toBe(ENTRY_SOURCE);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "/api/plugins/hello-plugin/entry?expectedVersion=1.0.0&expectedContentHash=abc123",
    );
    expect(init.method).toBe("GET");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(init.body).toBeUndefined();
  });

  it("throws a plain error carrying the server code on a 409 guard mismatch", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(409, {
        ok: false,
        error: {
          code: "revision_conflict",
          message: "The installed plugin content hash does not match the requested content hash.",
          requestId: "req-1",
          retryable: false,
          details: { reason: "hash_mismatch" },
        },
      }),
    );
    const handler = createReadPluginEntryHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(entryContext())).rejects.toThrow(
      "Plugin entry request failed (revision_conflict): The installed plugin content hash does not match the requested content hash.",
    );
  });

  it("throws a plain error carrying the server code on a 503 kill-switch refusal", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(503, {
        ok: false,
        error: {
          code: "plugin_disabled",
          message: "Plugins are disabled by the kill switch.",
          requestId: "req-1",
          retryable: true,
          details: {},
        },
      }),
    );
    const handler = createReadPluginEntryHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(entryContext())).rejects.toThrow(
      "Plugin entry request failed (plugin_disabled): Plugins are disabled by the kill switch.",
    );
  });

  it("throws on a success envelope whose data is not a valid entry payload", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { version: "1.0.0", contentHash: "abc123" },
      }),
    );
    const handler = createReadPluginEntryHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(entryContext())).rejects.toThrow(
      "Plugin entry response is not valid.",
    );
  });
});

describe("plugin_read_entry through the web invoke adapter", () => {
  it("routes plugin_read_entry with the pluginId path and the guard query", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { source: ENTRY_SOURCE, version: "1.0.0", contentHash: "abc123" },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_read_entry",
      createReadPluginEntryHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(
      adapter.invoke("plugin_read_entry", {
        pluginId: "hello-plugin",
        expectedVersion: "1.0.0",
        expectedContentHash: "abc123",
      }),
    ).resolves.toBe(ENTRY_SOURCE);
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "/api/plugins/hello-plugin/entry?expectedVersion=1.0.0&expectedContentHash=abc123",
    );
  });
});
