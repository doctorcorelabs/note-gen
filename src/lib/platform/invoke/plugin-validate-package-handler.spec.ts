// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// Behavior specs for the plugin_validate_package backend handler
// (AD-1193): the handler forwards the routed request to POST
// /api/plugins/validate-package with the CSRF header and unwraps
// the canonical success envelope. No test sends real HTTP.
//
// Run: `pnpm vitest run --project unit src/lib/platform/invoke/plugin-validate-package-handler.spec.ts`
// from the repo root.
//
// What is pinned here: the request shape, the success totals, and
// the error kind round-trip (the server-reported pluginError kind
// travels as the reason of a PlatformCapabilityError, which the
// adapter rethrows unchanged so the client call can map it back
// to the PluginError code). The adapter-level path is pinned at
// the bottom: WebInvokeAdapter + registered handler + stub fetch.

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

function kindErrorResponse(status: number, code: string, kind: string): unknown {
  return {
    ok: false,
    error: {
      code,
      message: "The plugin package listing is not valid.",
      requestId: "req-1",
      retryable: false,
      details: { pluginError: kind },
    },
  };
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

  it("throws a capability error with reason InvalidManifest on a structural failure", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, kindErrorResponse(400, "validation_failed", "InvalidManifest")),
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
    expect((thrown as PlatformCapabilityError).code).toBe("backend_error");
    expect((thrown as PlatformCapabilityError).reason).toBe("InvalidManifest");
  });

  it("throws a capability error with reason QuotaExceeded on a quota failure", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(413, kindErrorResponse(413, "payload_too_large", "QuotaExceeded")),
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

  it("throws a plain error when the server reports no pluginError kind", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(500, {
        ok: false,
        error: {
          code: "internal_error",
          message: "Internal server error.",
          requestId: "req-1",
          retryable: false,
          details: {},
        },
      }),
    );
    const handler = createValidatePluginPackageHandler({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(handler(contextWith(body))).rejects.toThrowError(/internal_error/);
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

describe("plugin_validate_package through the web invoke adapter", () => {
  it("returns the validated totals through invoke with the registered handler", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: { totalUncompressedBytes: 1500, entryCount: 2 },
      }),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_validate_package",
      createValidatePluginPackageHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        getCsrfToken: () => "tok-123",
      }),
    );
    const adapter = createWebInvokeAdapter(registry);
    await expect(
      adapter.invoke("plugin_validate_package", body),
    ).resolves.toEqual({ totalUncompressedBytes: 1500, entryCount: 2 });
  });

  it("surfaces the server kind as the invoke error reason through the adapter", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, kindErrorResponse(400, "validation_failed", "InvalidManifest")),
    );
    const registry = createHandlerRegistry();
    registry.register(
      "plugin_validate_package",
      createValidatePluginPackageHandler({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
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

  it("rejects with 501 when no handler is registered (phase 3b, not built yet)", async () => {
    const adapter = createWebInvokeAdapter(createHandlerRegistry());
    let thrown: unknown;
    try {
      await adapter.invoke("plugin_validate_package", body);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PlatformCapabilityError);
    expect((thrown as PlatformCapabilityError).code).toBe("not_implemented");
    expect((thrown as PlatformCapabilityError).reason).toContain("HTTP 501");
  });
});
