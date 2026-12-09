// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Behavior specs for the plugin_commit_host_state and
// plugin_import_local backend handlers (AD-1207, desain E1 seksi
// 5 endpoints 2 and 4): each handler forwards the routed request
// with the CSRF header and unwraps the canonical success
// envelope. No test sends real HTTP.
//
// Run: `pnpm vitest run --project unit src/lib/platform/invoke/plugin-host-state-write-handlers.spec.ts`
// from the repo root.
//
// What is pinned here: the request shapes (commit carries the
// workspaceId query and the { expectedRevision, nextState } JSON
// body; import carries the { entries, archiveBytes, manifest,
// files } JSON body), the success payloads, the error
// propagation (the server envelope code and message travel in a
// plain Error; the import pluginError kinds InvalidManifest and
// QuotaExceeded travel as the reason of a
// PlatformCapabilityError), and the adapter-level path (pinned at
// the bottom: WebInvokeAdapter + registered handlers + stub
// fetch).

import { describe, expect, it, vi } from "vitest";
import { PlatformCapabilityError } from "../errors";
import { createHandlerRegistry } from "./handlers";
import { createCommitPluginHostStateHandler } from "./plugin-commit-host-state-handler";
import { createImportPluginLocalHandler } from "./plugin-import-local-handler";
import type { InvokeHandlerContext } from "./handlers";
import { createWebInvokeAdapter } from "./web";

const NEXT_STATE = {
  schemaVersion: 1,
  revision: 4,
  packageRevision: 2,
  workspaceIds: { main: "ws-1" },
  workspaces: {
    "ws-1": {
      "hello-plugin": {
        enablement: "workspace",
        permissions: {},
        settings: {},
      },
    },
  },
  deviceSettings: {},
  failures: {},
  developerSources: {},
  pendingUpdates: {},
  allWorkspacePlugins: {},
};

function commitContext(): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_commit_host_state",
      method: "PUT",
      path: "/api/plugins/host-state",
      group: "plugins",
      phase: "3b",
    },
    args: { expectedRevision: 3, nextState: NEXT_STATE },
    request: {
      method: "PUT",
      path: "/api/plugins/host-state",
      query: { workspaceId: "ws-1" },
      body: { expectedRevision: 3, nextState: NEXT_STATE },
    },
  };
}

const IMPORT_BODY = {
  entries: [
    { path: "manifest.json", uncompressedSize: 500, compressedSize: 200, isDirectory: false, isSymlink: false },
    { path: "index.js", uncompressedSize: 1000, compressedSize: 400, isDirectory: false, isSymlink: false },
  ],
  archiveBytes: 1024,
  manifest: { id: "hello-plugin", version: "0.1.0" },
  files: [
    { path: "manifest.json", content: "{\"id\":\"hello-plugin\"}" },
    { path: "index.js", content: "export default {}" },
  ],
};

function importContext(): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_import_local",
      method: "POST",
      path: "/api/plugins/import",
      group: "plugins",
      phase: "3b",
    },
    args: IMPORT_BODY,
    request: {
      method: "POST",
      path: "/api/plugins/import",
      query: {},
      body: IMPORT_BODY,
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

describe("createCommitPluginHostStateHandler", () => {
  it("puts the routed path with the workspaceId query and the commit body, and returns the new revision and slice", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: {
          revision: 4,
          state: { "hello-plugin": { enablement: "workspace", permissions: {}, settings: {} } },
        },
      }),
    );
    const handler = createCommitPluginHostStateHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    await expect(handler(commitContext())).resolves.toEqual({
      revision: 4,
      state: { "hello-plugin": { enablement: "workspace", permissions: {}, settings: {} } },
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/host-state?workspaceId=ws-1");
    expect(init.method).toBe("PUT");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(JSON.parse(init.body as string)).toEqual({
      expectedRevision: 3,
      nextState: NEXT_STATE,
    });
  });

  it("throws a plain error carrying the server code on a 409 revision conflict", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(409, {
        ok: false,
        error: {
          code: "revision_conflict",
          message: "The resource has changed. Reload and retry with the current revision.",
          requestId: "req-1",
          retryable: false,
          details: { expectedRevision: 3, currentRevision: 4 },
        },
      }),
    );
    const handler = createCommitPluginHostStateHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(commitContext())).rejects.toThrow(
      "Plugin host state commit failed (revision_conflict): The resource has changed. Reload and retry with the current revision.",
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
    const handler = createCommitPluginHostStateHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(commitContext())).rejects.toThrow(
      "Plugin host state commit failed (plugin_disabled): Plugins are disabled by the kill switch.",
    );
  });
});

describe("createImportPluginLocalHandler", () => {
  it("posts the routed path with the import body and returns the installed identity", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(201, {
        ok: true,
        data: { pluginId: "hello-plugin", version: "0.1.0", contentHash: "deadbeef" },
      }),
    );
    const handler = createImportPluginLocalHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    await expect(handler(importContext())).resolves.toEqual({
      pluginId: "hello-plugin",
      version: "0.1.0",
      contentHash: "deadbeef",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/import");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(JSON.parse(init.body as string)).toEqual(IMPORT_BODY);
  });

  it("throws a PlatformCapabilityError with the InvalidManifest kind on a 400 manifest failure", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        ok: false,
        error: {
          code: "validation_failed",
          message: "The plugin package listing is not valid.",
          requestId: "req-1",
          retryable: false,
          details: { pluginError: "InvalidManifest" },
        },
      }),
    );
    const handler = createImportPluginLocalHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const error = await handler(importContext()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlatformCapabilityError);
    expect((error as PlatformCapabilityError).reason).toBe("InvalidManifest");
  });

  it("throws a PlatformCapabilityError with the QuotaExceeded kind on a 413 entry-limit failure", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(413, {
        ok: false,
        error: {
          code: "payload_too_large",
          message: "The plugin package exceeds its size or count limit.",
          requestId: "req-1",
          retryable: false,
          details: { pluginError: "QuotaExceeded" },
        },
      }),
    );
    const handler = createImportPluginLocalHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const error = await handler(importContext()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlatformCapabilityError);
    expect((error as PlatformCapabilityError).reason).toBe("QuotaExceeded");
  });

  it("throws a plain error carrying the server code on a 409 same-version conflict", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(409, {
        ok: false,
        error: {
          code: "already_exists",
          message: "The plugin is already installed with this version.",
          requestId: "req-1",
          retryable: false,
          details: { pluginId: "hello-plugin", version: "0.1.0" },
        },
      }),
    );
    const handler = createImportPluginLocalHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(importContext())).rejects.toThrow(
      "Plugin import failed (already_exists): The plugin is already installed with this version.",
    );
  });
});

describe("plugin host-state write commands through the web invoke adapter", () => {
  it("routes plugin_commit_host_state with the workspaceId argument as the query", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { revision: 4, state: {} },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_commit_host_state",
      createCommitPluginHostStateHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(
      adapter.invoke("plugin_commit_host_state", {
        expectedRevision: 3,
        nextState: NEXT_STATE,
        workspaceId: "ws-9",
      }),
    ).resolves.toEqual({ revision: 4, state: {} });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/host-state?workspaceId=ws-9");
    expect(init.method).toBe("PUT");
    // The workspaceId argument is relocated to the query; the
    // forwarded body stays exactly { expectedRevision, nextState }.
    expect(JSON.parse(init.body as string)).toEqual({
      expectedRevision: 3,
      nextState: NEXT_STATE,
    });
  });

  it("routes plugin_import_local with no query", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(201, {
        ok: true,
        data: { pluginId: "hello-plugin", version: "0.1.0", contentHash: "deadbeef" },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_import_local",
      createImportPluginLocalHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(adapter.invoke("plugin_import_local", IMPORT_BODY)).resolves.toEqual({
      pluginId: "hello-plugin",
      version: "0.1.0",
      contentHash: "deadbeef",
    });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/import");
  });
});
