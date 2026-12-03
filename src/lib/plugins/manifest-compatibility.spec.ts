// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the fork plugin platform and the single compatibility
// check (DA14-N05, DA14-N06, G-F2-6 W6): 'web' as a fork-local
// platform, web acceptance of desktop-or-web manifests, and the one
// wrapper assertPluginCompatibility (Tahap0 P-03 merge decision: the
// W6-B fork wrapper assertForkPluginCompatibility was removed and its
// platform-specific rule folded into assertPluginCompatibility).
//
// On the web host the wrapper agrees exactly with
// manifestDeclaresExecutionPlatform; on a desktop host it is stricter
// (a web-only plugin is rejected there). The tests below lock both.
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from "vitest";

import { isPluginError, PluginError } from "@notegen/plugin-api";

import {
  assertPluginCompatibility,
  manifestSupportsPlatform,
  parsePluginManifest,
  type ForkPluginPlatform,
} from "./manifest";
import { manifestDeclaresExecutionPlatform } from "./plugin-platform";

function baseManifest(): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: "com.example.compat-test",
    name: "Compat test",
    version: "0.1.0",
    apiVersion: "^0.1.0",
    minAppVersion: "0.39.2",
    platforms: ["desktop"],
    entry: "main.js",
    activationEvents: [],
    permissions: {},
    contributes: {},
  };
}

function errorCode(value: unknown): string | undefined {
  return isPluginError(value) ? (value as PluginError).code : undefined;
}

function errorMessage(value: unknown): string | undefined {
  return value instanceof Error ? value.message : undefined;
}

describe("fork plugin platform", () => {
  it("parses a manifest that declares the web platform", () => {
    const manifest = parsePluginManifest({ ...baseManifest(), platforms: ["web"] });
    expect(manifest.platforms).toEqual(["web"]);
  });

  it("accepts desktop-or-web manifests on web, rejects ios-only", () => {
    expect(manifestSupportsPlatform(["desktop"], "web")).toBe(true);
    expect(manifestSupportsPlatform(["web"], "web")).toBe(true);
    expect(manifestSupportsPlatform(["desktop", "web"], "web")).toBe(true);
    expect(manifestSupportsPlatform(["ios"], "web")).toBe(false);
    expect(manifestSupportsPlatform(["android"], "web")).toBe(false);
  });

  it("requires an exact match on non-web platforms", () => {
    expect(manifestSupportsPlatform(["desktop"], "desktop")).toBe(true);
    expect(manifestSupportsPlatform(["web"], "desktop")).toBe(false);
    expect(manifestSupportsPlatform(["ios"], "ios")).toBe(true);
    expect(manifestSupportsPlatform(["desktop"], "ios")).toBe(false);
  });
});

describe("embedded views on web", () => {
  const embeddedView = {
    id: "view1",
    name: "View 1",
    script: "view.js",
    style: "view.css",
  };

  it("accepts embedded views on a web manifest", () => {
    const manifest = parsePluginManifest({
      ...baseManifest(),
      platforms: ["web"],
      resources: { embeddedViews: [embeddedView] },
    });
    expect(manifest.platforms).toEqual(["web"]);
  });

  it("still rejects embedded views on an ios-only manifest", () => {
    let caught: unknown;
    try {
      parsePluginManifest({
        ...baseManifest(),
        platforms: ["ios"],
        resources: { embeddedViews: [embeddedView] },
      });
    } catch (error) {
      caught = error;
    }
    expect(errorCode(caught)).toBe("InvalidManifest");
  });
});

describe("assertPluginCompatibility", () => {
  it("accepts a desktop plugin on web", () => {
    const manifest = parsePluginManifest(baseManifest());
    expect(() => assertPluginCompatibility(manifest, {
      appVersion: "0.39.2",
      platform: "web",
    })).not.toThrow();
  });

  it("accepts a web-declared plugin on web", () => {
    const manifest = parsePluginManifest({ ...baseManifest(), platforms: ["web"] });
    expect(() => assertPluginCompatibility(manifest, {
      appVersion: "0.39.2",
      platform: "web",
    })).not.toThrow();
  });

  it("rejects an ios-only plugin on web with an explicit Incompatible error", () => {
    const manifest = parsePluginManifest({ ...baseManifest(), platforms: ["ios"] });
    let caught: unknown;
    try {
      assertPluginCompatibility(manifest, { appVersion: "0.39.2", platform: "web" });
    } catch (error) {
      caught = error;
    }
    expect(errorCode(caught)).toBe("Incompatible");
    expect(errorMessage(caught)).toBe("Plugin does not support web");
  });

  it("rejects a plugin whose minAppVersion is above the app version", () => {
    const manifest = parsePluginManifest({ ...baseManifest(), minAppVersion: "99.0.0" });
    let caught: unknown;
    try {
      assertPluginCompatibility(manifest, { appVersion: "0.39.2", platform: "web" });
    } catch (error) {
      caught = error;
    }
    expect(errorCode(caught)).toBe("Incompatible");
    expect(errorMessage(caught)).toBe("Plugin requires NoteGen 99.0.0 or newer");
  });

  it("rejects an unsupported apiVersion range", () => {
    const manifest = parsePluginManifest({ ...baseManifest(), apiVersion: "^9.0.0" });
    let caught: unknown;
    try {
      assertPluginCompatibility(manifest, { appVersion: "0.39.2", platform: "web" });
    } catch (error) {
      caught = error;
    }
    expect(errorCode(caught)).toBe("Incompatible");
  });

  it("rejects a web-only plugin on a desktop host (stricter than the execution-platform check)", () => {
    const manifest = parsePluginManifest({ ...baseManifest(), platforms: ["web"] });
    let caught: unknown;
    try {
      assertPluginCompatibility(manifest, { appVersion: "0.39.2", platform: "desktop" });
    } catch (error) {
      caught = error;
    }
    expect(errorCode(caught)).toBe("Incompatible");
    expect(errorMessage(caught)).toBe("Plugin does not support desktop");
  });

  it("agrees with manifestDeclaresExecutionPlatform on web for every case in the matrix", () => {
    const cases: Array<{ platforms: ForkPluginPlatform[] }> = [
      { platforms: ["desktop"] },
      { platforms: ["web"] },
      { platforms: ["ios"] },
      { platforms: ["android"] },
      { platforms: ["desktop", "web"] },
      { platforms: ["desktop", "ios"] },
      { platforms: ["ios", "android"] },
    ];
    for (const testCase of cases) {
      const manifest = parsePluginManifest({
        ...baseManifest(),
        platforms: testCase.platforms,
      });
      const wrapperOutcome = (() => {
        try {
          assertPluginCompatibility(manifest, { appVersion: "0.39.2", platform: "web" });
          return "ok";
        } catch (error) {
          return errorCode(error);
        }
      })();
      const executionPlatformOutcome = manifestDeclaresExecutionPlatform(testCase.platforms)
        ? "ok"
        : "Incompatible";
      expect(wrapperOutcome).toBe(executionPlatformOutcome);
    }
  });
});
