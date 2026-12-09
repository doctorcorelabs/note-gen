// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Behavior specs for the plugin_rollback,
// plugin_confirm_activation, and plugin_uninstall backend
// handlers (AD-1207, desain E1 seksi 5 endpoints 5 to 7): each
// handler forwards the routed request with the CSRF header and
// unwraps the canonical success envelope. No test sends real HTTP.
//
// Run: `pnpm vitest run --project unit src/lib/platform/invoke/plugin-lifecycle-handlers.spec.ts`
// from the repo root.
//
// What is pinned here: the request shape (the {pluginId} path
// placeholder is already substituted by the adapter; confirm
// carries { version, expectedContentHash } and uninstall carries
// { removeData } as the JSON body; rollback carries an empty
// body), the success payloads, and the error propagation (the
// server envelope code and message travel in a plain Error).
// The adapter-level path is pinned at the bottom: WebInvokeAdapter
// + registered handlers + stub fetch.

import { describe, expect, it, vi } from "vitest";
import { createHandlerRegistry } from "./handlers";
import { createConfirmPluginActivationHandler } from "./plugin-confirm-activation-handler";
import { createRollbackPluginHandler } from "./plugin-rollback-handler";
import { createUninstallPluginHandler } from "./plugin-uninstall-handler";
import type { InvokeHandlerContext } from "./handlers";
import { createWebInvokeAdapter } from "./web";

function rollbackContext(): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_rollback",
      method: "POST",
      path: "/api/plugins/{pluginId}/rollback",
      group: "plugins",
      phase: "3b",
    },
    args: { pluginId: "hello-plugin" },
    request: {
      method: "POST",
      path: "/api/plugins/hello-plugin/rollback",
      query: {},
      body: {},
    },
  };
}

function confirmContext(): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_confirm_activation",
      method: "POST",
      path: "/api/plugins/{pluginId}/confirm-activation",
      group: "plugins",
      phase: "3b",
    },
    args: {
      pluginId: "hello-plugin",
      version: "0.2.0",
      expectedContentHash: "def456",
    },
    request: {
      method: "POST",
      path: "/api/plugins/hello-plugin/confirm-activation",
      query: {},
      body: { version: "0.2.0", expectedContentHash: "def456" },
    },
  };
}

function uninstallContext(): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_uninstall",
      method: "DELETE",
      path: "/api/plugins/{pluginId}",
      group: "plugins",
      phase: "3b",
    },
    args: { pluginId: "hello-plugin", removeData: true },
    request: {
      method: "DELETE",
      path: "/api/plugins/hello-plugin",
      query: {},
      body: { removeData: true },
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

describe("createRollbackPluginHandler", () => {
  it("posts to the resolved rollback path and returns the restored identity", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { pluginId: "hello-plugin", version: "0.1.0", contentHash: "abc123" },
      }),
    );
    const handler = createRollbackPluginHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    await expect(handler(rollbackContext())).resolves.toEqual({
      pluginId: "hello-plugin",
      version: "0.1.0",
      contentHash: "abc123",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/hello-plugin/rollback");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(init.body).toBe("{}");
  });

  it("throws a plain error carrying the server code on a 409 without a previous version", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(409, {
        ok: false,
        error: {
          code: "revision_conflict",
          message: "The plugin has no previous version to roll back to.",
          requestId: "req-1",
          retryable: false,
          details: { reason: "no_previous_version" },
        },
      }),
    );
    const handler = createRollbackPluginHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(rollbackContext())).rejects.toThrow(
      "Plugin rollback request failed (revision_conflict): The plugin has no previous version to roll back to.",
    );
  });

  it("throws a plain error carrying the server code on a 503 kill-switch rejection", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(503, {
        ok: false,
        error: {
          code: "plugin_disabled",
          message: "Plugins are disabled.",
          requestId: "req-1",
          retryable: true,
          details: {},
        },
      }),
    );
    const handler = createRollbackPluginHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(rollbackContext())).rejects.toThrow(
      "Plugin rollback request failed (plugin_disabled): Plugins are disabled.",
    );
  });
});

describe("createConfirmPluginActivationHandler", () => {
  it("posts the version and hash to the resolved confirm path and returns the confirmed identity", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { pluginId: "hello-plugin", version: "0.2.0", contentHash: "def456" },
      }),
    );
    const handler = createConfirmPluginActivationHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    await expect(handler(confirmContext())).resolves.toEqual({
      pluginId: "hello-plugin",
      version: "0.2.0",
      contentHash: "def456",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/hello-plugin/confirm-activation");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(init.body).toBe(JSON.stringify({ version: "0.2.0", expectedContentHash: "def456" }));
  });

  it("throws a plain error carrying the server code on a 409 hash mismatch", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(409, {
        ok: false,
        error: {
          code: "revision_conflict",
          message: "The pending activation does not match the requested version and content hash.",
          requestId: "req-1",
          retryable: false,
          details: { reason: "hash_mismatch" },
        },
      }),
    );
    const handler = createConfirmPluginActivationHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(confirmContext())).rejects.toThrow(
      "Plugin activation confirmation request failed (revision_conflict): The pending activation does not match the requested version and content hash.",
    );
  });

  it("throws a plain error carrying the server code on a 404 unknown plugin", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(404, {
        ok: false,
        error: {
          code: "not_found",
          message: "The plugin is not installed.",
          requestId: "req-1",
          retryable: false,
          details: {},
        },
      }),
    );
    const handler = createConfirmPluginActivationHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(confirmContext())).rejects.toThrow(
      "Plugin activation confirmation request failed (not_found): The plugin is not installed.",
    );
  });
});

describe("createUninstallPluginHandler", () => {
  it("deletes the resolved path with the removeData body and returns the removal result", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { pluginId: "hello-plugin", removedData: true },
      }),
    );
    const handler = createUninstallPluginHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    await expect(handler(uninstallContext())).resolves.toEqual({
      pluginId: "hello-plugin",
      removedData: true,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/hello-plugin");
    expect(init.method).toBe("DELETE");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(init.body).toBe(JSON.stringify({ removeData: true }));
  });

  it("throws a plain error carrying the server code on a 404 unknown plugin", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(404, {
        ok: false,
        error: {
          code: "not_found",
          message: "The plugin is not installed.",
          requestId: "req-1",
          retryable: false,
          details: {},
        },
      }),
    );
    const handler = createUninstallPluginHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(uninstallContext())).rejects.toThrow(
      "Plugin uninstall request failed (not_found): The plugin is not installed.",
    );
  });
});

describe("plugin lifecycle commands through the web invoke adapter", () => {
  it("routes plugin_rollback with the pluginId argument in the path and an empty body", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { pluginId: "hello-plugin", version: "0.1.0", contentHash: "abc123" },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_rollback",
      createRollbackPluginHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(adapter.invoke("plugin_rollback", { pluginId: "hello-plugin" })).resolves.toEqual({
      pluginId: "hello-plugin",
      version: "0.1.0",
      contentHash: "abc123",
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/hello-plugin/rollback");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
  });

  it("routes plugin_confirm_activation with the version and hash as the body", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { pluginId: "hello-plugin", version: "0.2.0", contentHash: "def456" },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_confirm_activation",
      createConfirmPluginActivationHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(
      adapter.invoke("plugin_confirm_activation", {
        pluginId: "hello-plugin",
        version: "0.2.0",
        expectedContentHash: "def456",
      }),
    ).resolves.toEqual({ pluginId: "hello-plugin", version: "0.2.0", contentHash: "def456" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/hello-plugin/confirm-activation");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ version: "0.2.0", expectedContentHash: "def456" }));
  });

  it("routes plugin_uninstall with the removeData flag as the body", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { pluginId: "hello-plugin", removedData: false },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_uninstall",
      createUninstallPluginHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(
      adapter.invoke("plugin_uninstall", { pluginId: "hello-plugin", removeData: false }),
    ).resolves.toEqual({ pluginId: "hello-plugin", removedData: false });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/hello-plugin");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBe(JSON.stringify({ removeData: false }));
  });
});
