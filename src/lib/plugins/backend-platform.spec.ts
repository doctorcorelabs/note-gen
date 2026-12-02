// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the web plugin platform and app version seams
// (DA14-N05, DA14-N06, G-F2-6 W6).
//
// The suite runs in a Node environment with no Tauri shell marker,
// which is the web-mode branch: the platform seam must report 'web'
// (not the 'desktop' masquerade the old code returned) and the app
// version must be the build version from the OS adapter, not the
// '0.0.0' placeholder. The desktop branch cannot run under Vitest
// (no Tauri shell); it is covered by the desktop build, and the
// parity tests in manifest-compatibility.spec.ts lock the desktop
// behavior of the compatibility wrapper that reads these values.
//
// Runner: Vitest, unit project (vitest run --project unit).

import { describe, expect, it } from "vitest";

import { registerPlatformAdapter } from "../platform/registry";
import { createWebOsAdapter } from "../platform/os/os.web";

import { getAppVersion, getPluginPlatform } from "./backend";

// The unit project does not run the app boot wiring, so the platform
// adapters are unregistered here. Register the web OS adapter exactly
// as wiring.ts does, so getAppVersion() reads the real build version
// through the same seam the app uses.
registerPlatformAdapter("os", createWebOsAdapter(), ["web"]);

describe("web plugin platform and app version", () => {
  it("reports the web platform in a non-Tauri runtime", async () => {
    await expect(getPluginPlatform()).resolves.toBe("web");
  });

  it("returns the build version, not the 0.0.0 placeholder, in web mode", async () => {
    await expect(getAppVersion()).resolves.toBe("0.39.2");
  });
});
