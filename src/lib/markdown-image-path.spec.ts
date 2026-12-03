// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for toWorkspaceMediaRelativePath (Fase 1, V3-23).
// The helper prepares funnel inputs for the web asset adapter,
// which only accepts workspace-relative paths and builds the
// authenticated media URL from them; the adapter's own URL
// building is covered by its test file, so this suite asserts
// the normalizer output shape and the markdown round-trip only
// and never imports an adapter implementation directly.
//
// Runner: Vitest, unit project (vitest run --project unit). Pure
// functions only; no DOM, no network.

import { describe, expect, it } from "vitest";

import {
  resolveImagePathFromMarkdown,
  toMarkdownImagePath,
  toWorkspaceMediaRelativePath,
} from "./markdown-image-path";

describe("toWorkspaceMediaRelativePath", () => {
  it("leaves plain relative paths unchanged", () => {
    expect(toWorkspaceMediaRelativePath("assets/a.png", false)).toBe("assets/a.png");
    expect(toWorkspaceMediaRelativePath("notes/assets/a.png", true)).toBe(
      "notes/assets/a.png",
    );
  });

  it("normalizes separators and leading markers", () => {
    expect(toWorkspaceMediaRelativePath("notes\\assets\\a.png", false)).toBe(
      "notes/assets/a.png",
    );
    expect(toWorkspaceMediaRelativePath("./assets/a.png", false)).toBe("assets/a.png");
    expect(toWorkspaceMediaRelativePath("/assets/a.png", false)).toBe("assets/a.png");
    expect(toWorkspaceMediaRelativePath("notes//assets///a.png", false)).toBe(
      "notes/assets/a.png",
    );
    expect(toWorkspaceMediaRelativePath("  assets/a.png  ", false)).toBe("assets/a.png");
  });

  it("strips the default-workspace article prefix only for default workspaces", () => {
    expect(toWorkspaceMediaRelativePath("article/notes/a.png", false)).toBe(
      "notes/a.png",
    );
    expect(toWorkspaceMediaRelativePath("article/notes/a.png", true)).toBe(
      "article/notes/a.png",
    );
    expect(toWorkspaceMediaRelativePath("article-notes/a.png", false)).toBe(
      "article-notes/a.png",
    );
  });

  it("keeps traversal segments for the adapter to reject", () => {
    expect(toWorkspaceMediaRelativePath("../a.png", false)).toBe("../a.png");
    expect(toWorkspaceMediaRelativePath("notes/../../a.png", false)).toBe(
      "notes/../../a.png",
    );
  });
});

describe("adapter input contract", () => {
  it("produces a relative path from markdown-relative image references", () => {
    const workspacePath = resolveImagePathFromMarkdown(
      "notes/meeting.md",
      "assets/diagram.png",
    );
    expect(workspacePath).toBe("notes/assets/diagram.png");
    const normalized = toWorkspaceMediaRelativePath(workspacePath ?? "", false);
    expect(normalized).toBe("notes/assets/diagram.png");
    expect(normalized.startsWith("/")).toBe(false);
    expect(normalized.startsWith("http")).toBe(false);
  });

  it("round-trips upload paths through markdown-relative form", () => {
    const markdownPath = "notes/meeting.md";
    const workspaceImagePath = "notes/assets/uuid-1.png";
    const markdownRelative = toMarkdownImagePath(markdownPath, workspaceImagePath);
    expect(markdownRelative).toBe("assets/uuid-1.png");
    const resolved = resolveImagePathFromMarkdown(markdownPath, markdownRelative);
    expect(resolved).toBe(workspaceImagePath);
    const normalized = toWorkspaceMediaRelativePath(resolved ?? "", false);
    expect(normalized).toBe(workspaceImagePath);
  });

  it("keeps decoded segments for the adapter to encode", () => {
    expect(toWorkspaceMediaRelativePath("my notes/a b.png", false)).toBe(
      "my notes/a b.png",
    );
  });

  it("leaves traversal visible instead of resolving it upward", () => {
    expect(toWorkspaceMediaRelativePath("../secret.png", false)).toBe("../secret.png");
  });
});

describe("DA-10-F16 resolveImagePathFromMarkdown escapes the root explicitly", () => {
  it("returns null instead of clamping silently at the root", () => {
    expect(resolveImagePathFromMarkdown("notes/meeting.md", "../../secret.png")).toBeNull();
    expect(resolveImagePathFromMarkdown("meeting.md", "../secret.png")).toBeNull();
    expect(resolveImagePathFromMarkdown("notes/sub/meeting.md", "../../../secret.png")).toBeNull();
  });

  it("treats encoded traversal exactly like plain traversal", () => {
    expect(resolveImagePathFromMarkdown("notes/meeting.md", "..%2f..%2fsecret.png")).toBeNull();
    // One encoded ".." from notes/ stays inside the root, exactly
    // like the plain form: both resolve to the root file.
    expect(resolveImagePathFromMarkdown("notes/meeting.md", "%2e%2e%2fsecret.png")).toBe(
      "secret.png",
    );
    expect(resolveImagePathFromMarkdown("notes/meeting.md", "../secret.png")).toBe("secret.png");
    // Two encoded ".." from notes/ escape the root.
    expect(
      resolveImagePathFromMarkdown("notes/meeting.md", "%2e%2e%2f%2e%2e%2fsecret.png"),
    ).toBeNull();
    expect(resolveImagePathFromMarkdown("meeting.md", "..%2Fsecret.png")).toBeNull();
    expect(
      resolveImagePathFromMarkdown("notes/sub/meeting.md", "..%2f..%2f..%2fsecret.png"),
    ).toBeNull();
  });

  it("still resolves traversal that stays inside the root", () => {
    expect(resolveImagePathFromMarkdown("notes/sub/meeting.md", "../assets/x.png")).toBe(
      "notes/assets/x.png",
    );
    expect(resolveImagePathFromMarkdown("notes/sub/meeting.md", "..%2fassets%2fx.png")).toBe(
      "notes/assets/x.png",
    );
  });

  it("decodes the whole path before splitting, so encoded separators count", () => {
    expect(resolveImagePathFromMarkdown("notes/meeting.md", "assets%2Fdiagram.png")).toBe(
      "notes/assets/diagram.png",
    );
    expect(resolveImagePathFromMarkdown("notes/meeting.md", "assets%20name/diagram.png")).toBe(
      "notes/assets name/diagram.png",
    );
  });

  it("keeps plain relative resolution unchanged", () => {
    expect(resolveImagePathFromMarkdown("notes/meeting.md", "assets/diagram.png")).toBe(
      "notes/assets/diagram.png",
    );
    expect(resolveImagePathFromMarkdown("notes/meeting.md", "./assets/diagram.png")).toBe(
      "notes/assets/diagram.png",
    );
  });
});
