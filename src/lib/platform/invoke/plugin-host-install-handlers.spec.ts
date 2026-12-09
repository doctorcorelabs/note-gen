// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Behavior specs for the plugin_read_host_state and
// plugin_list_installed backend handlers (AD-1207, desain E1 seksi
// 5 endpoints 1 and 3): each handler forwards the routed GET
// request with the CSRF header and unwraps the canonical success
// envelope. No test sends real HTTP.
//
// Run: `pnpm vitest run --project unit src/lib/platform/invoke/plugin-host-install-handlers.spec.ts`
// from the repo root.
//
// What is pinned here: the request shape (host-state carries the
// workspaceId query; installed carries none), the success payloads,
// and the error propagation (the server envelope code and message
// travel in a plain Error). The adapter-level path is pinned at
// the bottom: WebInvokeAdapter + registered handlers + stub fetch.

import { describe, expect, it, vi } from "vitest";
import { createHandlerRegistry } from "./handlers";
import { createListInstalledPluginsHandler } from "./plugin-list-installed-handler";
import { createReadPluginHostStateHandler } from "./plugin-read-host-state-handler";
import type { InvokeHandlerContext } from "./handlers";
import { createWebInvokeAdapter } from "./web";

function hostStateContext(): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_read_host_state",
      method: "GET",
      path: "/api/plugins/host-state",
      group: "plugins",
      phase: "3b",
    },
    args: { workspaceId: "ws-1" },
    request: {
      method: "GET",
      path: "/api/plugins/host-state",
      query: { workspaceId: "ws-1" },
      body: undefined,
    },
  };
}

function installedContext(): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_list_installed",
      method: "GET",
      path: "/api/plugins/installed",
      group: "plugins",
      phase: "3b",
    },
    args: {},
    request: {
      method: "GET",
      path: "/api/plugins/installed",
      query: {},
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

describe("createReadPluginHostStateHandler", () => {
  it("gets the routed path with the workspaceId query and returns the host-state slice", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: {
          revision: 3,
          state: { "hello-plugin": { enablement: "workspace" } },
          killSwitchActive: false,
          phase: "off",
        },
      }),
    );
    const handler = createReadPluginHostStateHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    await expect(handler(hostStateContext())).resolves.toEqual({
      revision: 3,
      state: { "hello-plugin": { enablement: "workspace" } },
      killSwitchActive: false,
      phase: "off",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/host-state?workspaceId=ws-1");
    expect(init.method).toBe("GET");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(init.body).toBeUndefined();
  });

  it("throws a plain error carrying the server code on a 400 validation failure", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        ok: false,
        error: {
          code: "validation_failed",
          message: "The workspaceId query is required.",
          requestId: "req-1",
          retryable: false,
          details: { field: "workspaceId" },
        },
      }),
    );
    const handler = createReadPluginHostStateHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(hostStateContext())).rejects.toThrow(
      "Plugin host state request failed (validation_failed): The workspaceId query is required.",
    );
  });
});

describe("createListInstalledPluginsHandler", () => {
  it("gets the routed path and returns the installed list without entry_source", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: {
          plugins: [
            {
              pluginId: "hello-plugin",
              version: "0.1.0",
              contentHash: "abc123",
              source: "local",
              manifest: { id: "hello-plugin", version: "0.1.0" },
              installedAt: 1796000000000,
              pendingActivation: null,
            },
          ],
        },
      }),
    );
    const handler = createListInstalledPluginsHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    const result = await handler(installedContext());
    await expect(result).toEqual({
      plugins: [
        {
          pluginId: "hello-plugin",
          version: "0.1.0",
          contentHash: "abc123",
          source: "local",
          manifest: { id: "hello-plugin", version: "0.1.0" },
          installedAt: 1796000000000,
          pendingActivation: null,
        },
      ],
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/installed");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(init.body).toBeUndefined();
  });

  it("throws a plain error carrying the server code on a 401 failure", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, {
        ok: false,
        error: {
          code: "unauthenticated",
          message: "Authentication is required.",
          requestId: "req-1",
          retryable: false,
          details: {},
        },
      }),
    );
    const handler = createListInstalledPluginsHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(installedContext())).rejects.toThrow(
      "Plugin installed list request failed (unauthenticated): Authentication is required.",
    );
  });
});

describe("plugin host-install commands through the web invoke adapter", () => {
  it("routes plugin_read_host_state with the workspaceId argument as the query", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { revision: 0, state: {}, killSwitchActive: false, phase: "off" },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_read_host_state",
      createReadPluginHostStateHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(
      adapter.invoke("plugin_read_host_state", { workspaceId: "ws-9" }),
    ).resolves.toEqual({ revision: 0, state: {}, killSwitchActive: false, phase: "off" });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/host-state?workspaceId=ws-9");
  });

  it("routes plugin_list_installed with no query", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { ok: true, data: { plugins: [] } }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_list_installed",
      createListInstalledPluginsHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(adapter.invoke("plugin_list_installed", {})).resolves.toEqual({ plugins: [] });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/installed");
  });
});
