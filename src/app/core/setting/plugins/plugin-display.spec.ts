// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the web marketplace release selection (DA14-K03,
// G-F2-6 W6): getLatestWebRelease mirrors getLatestDesktopRelease
// with the 'web' platform, and getPluginUpdatedAt takes a platform.
//
// The market index carries no web releases yet, so the web cases
// below use synthetic entries; the first test documents that a
// desktop-only entry honestly has no web release.
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from "vitest";

import type { PluginMarketEntry, PluginMarketRelease } from "@/lib/plugins/types";

import {
  getLatestDesktopRelease,
  getLatestWebRelease,
  getPluginUpdatedAt,
} from "./plugin-display";

/**
 * Test release builder. The platforms list is typed as strings (not
 * PluginPlatform) on purpose: the market index is JSON data and can
 * already carry 'web', while the static SDK type does not know 'web'
 * yet. The cast at the return is the same documented lag the
 * production code handles in getLatestWebRelease.
 */
function release(overrides: {
  version: string
  minAppVersion?: string
  apiVersion?: string
  platforms?: readonly string[]
  revoked?: string
  publishedAt?: string
}): PluginMarketRelease {
  return {
    version: overrides.version,
    minAppVersion: overrides.minAppVersion ?? "0.39.2",
    apiVersion: overrides.apiVersion ?? "^0.1.0",
    platforms: (overrides.platforms ?? ["desktop"]) as PluginMarketRelease["platforms"],
    packageUrl: "https://download.notegen.top/plugins/v1/packages/test.pkg",
    packageSha256: "0".repeat(64),
    publishedAt: overrides.publishedAt ?? "2026-01-01T00:00:00.000Z",
    ...(overrides.revoked !== undefined ? { revoked: overrides.revoked } : {}),
  };
}

function entry(releases: PluginMarketRelease[]): PluginMarketEntry {
  return {
    id: "com.example.market-test",
    name: "Market test",
    description: "Test entry",
    author: "Test",
    publisherId: "test",
    permissions: [],
    releases,
  };
}

describe("getLatestWebRelease", () => {
  it("returns undefined for a desktop-only entry", () => {
    const result = getLatestWebRelease(entry([release({ version: "1.0.0" })]), "0.39.2");
    expect(result).toBeUndefined();
  });

  it("returns the latest non-revoked web release", () => {
    const result = getLatestWebRelease(entry([
      release({ version: "1.0.0", platforms: ["web"], publishedAt: "2026-01-01T00:00:00.000Z" }),
      release({ version: "2.0.0", platforms: ["web"], publishedAt: "2026-02-01T00:00:00.000Z" }),
      release({ version: "3.0.0", platforms: ["web"], revoked: "2026-03-01T00:00:00.000Z" }),
    ]), "0.39.2");
    expect(result?.version).toBe("2.0.0");
  });

  it("ignores a web release whose minAppVersion is above the app version", () => {
    const result = getLatestWebRelease(entry([
      release({ version: "1.0.0", platforms: ["web"], minAppVersion: "99.0.0" }),
      release({ version: "0.9.0", platforms: ["web"] }),
    ]), "0.39.2");
    expect(result?.version).toBe("0.9.0");
  });

  it("ignores a web release whose apiVersion range does not cover the host API", () => {
    const result = getLatestWebRelease(entry([
      release({ version: "1.0.0", platforms: ["web"], apiVersion: "^9.0.0" }),
    ]), "0.39.2");
    expect(result).toBeUndefined();
  });

  it("does not change the desktop selection", () => {
    const testEntry = entry([
      release({ version: "1.0.0", platforms: ["desktop"] }),
      release({ version: "2.0.0", platforms: ["web"] }),
    ]);
    expect(getLatestDesktopRelease(testEntry, "0.39.2")?.version).toBe("1.0.0");
    expect(getLatestWebRelease(testEntry, "0.39.2")?.version).toBe("2.0.0");
  });
});

describe("getPluginUpdatedAt with a platform", () => {
  it("uses web releases for web and desktop releases for desktop", () => {
    const testEntry = entry([
      release({ version: "1.0.0", platforms: ["desktop"], publishedAt: "2026-01-01T00:00:00.000Z" }),
      release({ version: "2.0.0", platforms: ["web"], publishedAt: "2026-06-01T00:00:00.000Z" }),
    ]);
    expect(getPluginUpdatedAt(testEntry, "desktop")).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
    expect(getPluginUpdatedAt(testEntry, "web")).toBe(Date.parse("2026-06-01T00:00:00.000Z"));
  });

  it("defaults to desktop, preserving the old behavior", () => {
    const testEntry = entry([
      release({ version: "1.0.0", platforms: ["desktop"], publishedAt: "2026-01-01T00:00:00.000Z" }),
    ]);
    expect(getPluginUpdatedAt(testEntry)).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
  });
});
