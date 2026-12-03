// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Behavior specs for the plugin_validate_package backend handler
// (AD-1193): the handler forwards the routed request to POST
// /api/plugins/validate-package with the CSRF header and unwraps
// the canonical success envelope, and throws a capability error
// whose reason is exactly the server-reported PluginError kind
// (InvalidManifest or QuotaExceeded) so the kind survives the web
// adapter. No test sends real HTTP.
//
// Run: `pnpm vitest run --project unit src/lib/platform/invoke/plugin-validate-package-handler.spec.ts`
// from the repo root.

import { describe, expect, it, vi } from "vitest";
import { PlatformCapabilityError } from "../errors";
import { createHandlerRegistry } from "./handlers";
import { createValidatePluginPackageHandler } from "./plugin-validate-package-handler";
import type { InvokeHandlerContext } from "./handlers";
import { createWebInvokeAdapter } from "./web";

const body = {
  entries: [
    { path: "manifest.json", uncompressedSize: 500, compressedSize: 200, isDirectory: false, isSymlink: false },
    { path: "index.js", uncompressedSize: 1000, compressedSize: 400, isDirectory: false, isSymlink: false },
  ],
  archiveBytes: 1024,
};

function contextWith(requestBody: unknown): InvokeHandlerContext {
  return {
    route: {
      command: "plugin_validate_package",
      method: "POST",
      path: "/api/plugins/validate-package",
      group: "plugins",
      phase: "3b",
    },
    args: requestBody as Record<string, unknown>,
    request: {
      method: "POST",
      path: "/api/plugins/validate-package",
      query: {},
      body: requestBody,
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

describe("createValidatePluginPackageHandler", () => {
  it("posts the routed body with the CSRF header and returns the validated totals", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { totalUncompressedBytes: 1500, entryCount: 2 },
      }),
    );
    const handler = createValidatePluginPackageHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    await expect(handler(contextWith(body))).resolves.toEqual({
      totalUncompressedBytes: 1500,
      entryCount: 2,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/plugins/validate-package");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok-123");
    expect(JSON.parse(init.body as string)).toEqual(body);
  });

  it("throws a capability error with reason InvalidManifest on a validation failure", async () => {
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
    const handler = createValidatePluginPackageHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getCsrfToken: () => "tok-123",
    });
    let thrown: unknown;
    try {
      await handler(contextWith(body));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PlatformCapabilityError);
    expect((thrown as PlatformCapabilityError).reason).toBe("InvalidManifest");
  });

  it("throws a capability error with reason QuotaExceeded on a quota failure", async () => {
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
    const handler = createValidatePluginPackageHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    let thrown: unknown;
    try {
      await handler(contextWith(body));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PlatformCapabilityError);
    expect((thrown as PlatformCapabilityError).reason).toBe("QuotaExceeded");
  });

  it("throws a plain error carrying the server code when no plugin kind is reported", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        ok: false,
        error: {
          code: "validation_failed",
          message: "Request validation failed.",
          requestId: "req-1",
          retryable: false,
          details: { field: "archiveBytes" },
        },
      }),
    );
    const handler = createValidatePluginPackageHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(contextWith(body))).rejects.toThrowError(/validation_failed/);
  });

  it("throws a generic error when the response is not JSON", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => {
        throw new Error("not json");
      },
    }));
    const handler = createValidatePluginPackageHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(contextWith(body))).rejects.toThrowError(/http_500/);
  });
});

describe("plugin_validate_package through the web adapter", () => {
  it("returns the totals through invoke when the handler is registered", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { totalUncompressedBytes: 1500, entryCount: 2 },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_validate_package",
      createValidatePluginPackageHandler({ fetchImpl: fetchImpl as unknown as typeof fetch }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(adapter.invoke("plugin_validate_package", body)).resolves.toEqual({
      totalUncompressedBytes: 1500,
      entryCount: 2,
    });
  });

  it("keeps the InvalidManifest kind through invoke: the adapter rethrows the capability error", async () => {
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
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_validate_package",
      createValidatePluginPackageHandler({ fetchImpl: fetchImpl as unknown as typeof fetch }),
    );
    const adapter = createWebInvokeAdapter(registry);
    let thrown: unknown;
    try {
      await adapter.invoke("plugin_validate_package", body);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PlatformCapabilityError);
    expect((thrown as PlatformCapabilityError).reason).toBe("InvalidManifest");
  });
});
