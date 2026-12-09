// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Behavior specs for the plugin backend seam (AD-1207, desain E1
// seksi 2.6 butir iv, langkah (g)): the workspace selector on the
// host-state calls and the G3 kill-switch seam exception for the
// two host-state commands. The platform invoke is mocked; no test
// sends real HTTP and no test touches the Tauri shell. This file
// is separate from backend.spec.ts because that file uses the
// real platform (registerWebAdapters) and this file mocks it.
//
// Run: `pnpm vitest run --project unit src/lib/plugins/backend-kill-switch.spec.ts`
// from the repo root.
//
// What is pinned here:
// - readPluginHostState(workspaceId) invokes plugin_read_host_state
//   with the workspaceId argument (the web adapter turns a GET
//   argument into the ?workspaceId= query); a null selector sends
//   no argument.
// - commitPluginHostState(expectedRevision, nextState, workspaceId)
//   invokes plugin_commit_host_state with the frozen body shape
//   { expectedRevision, nextState } plus the workspaceId argument
//   (the commit handler relocates it to the query string).
// - While the switch is active, the two host-state commands pass
//   through invokePluginBackend and every other plugin command is
//   rejected with the explicit kill-switch error (G3 seam
//   exception, desain E1 seksi 2.6 butir iv).
// - Under the Tauri marker with the override cleared, other
//   commands pass through; with the override set, they reject.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { PluginError } from "@notegen/plugin-api";

import { __setTauriInternalsForTests } from "../platform/detect";

import {
  __resetPluginKillSwitchOverrideForTests,
  PLUGIN_KILL_SWITCH_MESSAGE,
  setPluginKillSwitchOverride,
} from "./plugin-kill-switch";

const mockInvoke = vi.fn();

vi.mock("@/lib/platform", () => ({
  platform: {
    invoke: {
      invoke: (...args: unknown[]) => mockInvoke(...args),
    },
  },
}));

import {
  commitPluginHostState,
  invokePluginBackend,
  readPluginHostState,
} from "./backend";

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

describe("plugin backend host-state calls (AD-1207 langkah (g))", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    __resetPluginKillSwitchOverrideForTests();
    __setTauriInternalsForTests(false);
  });

  it("reads host state with the workspaceId argument while the switch is active", async () => {
    const slice = { revision: 2, state: {}, killSwitchActive: true, phase: "off" };
    mockInvoke.mockResolvedValueOnce(slice);
    const result = await readPluginHostState("ws-1");
    expect(result).toEqual(slice);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledWith("plugin_read_host_state", { workspaceId: "ws-1" });
  });

  it("reads host state with no argument when the selector is null", async () => {
    mockInvoke.mockResolvedValueOnce(null);
    await readPluginHostState(null);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledWith("plugin_read_host_state", undefined);
  });

  it("commits host state with the frozen body plus the workspaceId argument", async () => {
    mockInvoke.mockResolvedValueOnce(undefined);
    await commitPluginHostState(2, NEXT_STATE, "ws-1");
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledWith("plugin_commit_host_state", {
      expectedRevision: 2,
      nextState: NEXT_STATE,
      workspaceId: "ws-1",
    });
  });

  it("commits host state with no workspaceId argument when the selector is null", async () => {
    mockInvoke.mockResolvedValueOnce(undefined);
    await commitPluginHostState(0, NEXT_STATE, null);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledWith("plugin_commit_host_state", {
      expectedRevision: 0,
      nextState: NEXT_STATE,
    });
  });

  it("lets the commit command through while the switch is active", async () => {
    mockInvoke.mockResolvedValueOnce(undefined);
    await invokePluginBackend<void>("plugin_commit_host_state", {
      expectedRevision: 2,
      nextState: NEXT_STATE,
      workspaceId: "ws-1",
    });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it("rejects every other plugin command while the switch is active", async () => {
    await expect(invokePluginBackend("plugin_list_installed")).rejects.toMatchObject({
      code: "UnavailableOnPlatform",
      message: PLUGIN_KILL_SWITCH_MESSAGE,
    });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("lets other commands through under the Tauri marker once the override is cleared", async () => {
    __setTauriInternalsForTests(true);
    try {
      setPluginKillSwitchOverride(false);
      mockInvoke.mockResolvedValueOnce([]);
      const result = await invokePluginBackend<unknown[]>("plugin_list_installed");
      expect(result).toEqual([]);
      expect(mockInvoke).toHaveBeenCalledTimes(1);
      expect(mockInvoke).toHaveBeenCalledWith("plugin_list_installed", undefined);
    } finally {
      __setTauriInternalsForTests(false);
    }
  });

  it("rejects other commands under the Tauri marker once the override is set", async () => {
    __setTauriInternalsForTests(true);
    try {
      setPluginKillSwitchOverride(true);
      await expect(invokePluginBackend("plugin_list_installed")).rejects.toBeInstanceOf(PluginError);
      expect(mockInvoke).not.toHaveBeenCalled();
    } finally {
      __setTauriInternalsForTests(false);
    }
  });
});
