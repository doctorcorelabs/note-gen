// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Behavior specs for the DA-2 IMP-02 import copy: one bad file
// must not abort the whole folder import; failures are collected
// per file and reported by name.
//
// Run: `pnpm vitest run --project unit src/app/core/main/file/use-markdown-import.spec.ts`

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readDir: vi.fn(),
  exists: vi.fn(),
  mkdir: vi.fn(),
  copyFile: vi.fn(),
  writeFile: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock("@/lib/platform", () => ({
  platform: {
    fs: {
      readDir: mocks.readDir,
      exists: mocks.exists,
      mkdir: mocks.mkdir,
      copyFile: mocks.copyFile,
      writeFile: mocks.writeFile,
      readFile: mocks.readFile,
    },
    path: {
      join: async (...parts: string[]) => parts.join("/"),
    },
  },
}));

vi.mock("@/stores/article", () => ({
  default: () => ({ loadFileTree: vi.fn() }),
}));

import {
  copyMarkdownFilesRecursively,
  copyPickedMarkdownFiles,
  MARKDOWN_IMPORT_MAX_FILE_BYTES,
  MARKDOWN_IMPORT_MAX_FILES,
} from "./use-markdown-import";
import type { DialogPickedFile } from "@/lib/platform";

function picked(name: string, size = 3): DialogPickedFile {
  return {
    name,
    relativePath: name,
    size,
    type: "text/markdown",
    file: {
      arrayBuffer: async () => new ArrayBuffer(3),
    } as File,
  };
}

describe("markdown import copy (IMP-02)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.exists.mockResolvedValue(false);
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.copyFile.mockResolvedValue(undefined);
    mocks.writeFile.mockResolvedValue(undefined);
  });

  it("picked files: a bad file in the middle does not abort the import", async () => {
    mocks.writeFile.mockImplementation(async (path: string) => {
      if (path.includes("bad.md")) {
        throw new Error("invalid_text_encoding");
      }
    });
    const result = await copyPickedMarkdownFiles(
      [picked("good-1.md"), picked("bad.md"), picked("good-2.md")],
      "target",
    );
    expect(result.copied).toBe(2);
    expect(result.failures).toEqual(["bad.md"]);
  });

  it("picked files: all files failing reports copied 0 with every name", async () => {
    mocks.writeFile.mockRejectedValue(new Error("too large"));
    const result = await copyPickedMarkdownFiles(
      [picked("a.md"), picked("b.md")],
      "target",
    );
    expect(result.copied).toBe(0);
    expect(result.failures).toEqual(["a.md", "b.md"]);
  });

  it("recursive copy: a failing file in a subdir keeps siblings copying", async () => {
    mocks.readDir.mockImplementation(async (dir: string) => {
      if (dir === "src") {
        return [
          { name: "top.md", isDirectory: false, isFile: true, isSymlink: false },
          { name: "sub", isDirectory: true, isFile: false, isSymlink: false },
        ];
      }
      if (dir === "src/sub") {
        return [
          { name: "bad.md", isDirectory: false, isFile: true, isSymlink: false },
          { name: "ok.md", isDirectory: false, isFile: true, isSymlink: false },
        ];
      }
      throw new Error(`unexpected dir ${dir}`);
    });
    mocks.copyFile.mockImplementation(async (from: string) => {
      if (from.includes("bad.md")) throw new Error("read failed");
    });
    const result = await copyMarkdownFilesRecursively("src", "target");
    expect(result.copied).toBe(2);
    expect(result.failures).toEqual(["bad.md"]);
  });

  it("picked files: .MD imports as markdown and skipped files are counted (DA-6 IMP-04/05)", async () => {
    mocks.exists.mockResolvedValue(false);
    const result = await copyPickedMarkdownFiles(
      [picked("Catatan.MD"), picked("lain.Md"), picked("dokumen.pdf"), picked(".hidden.md")],
      "target",
    );
    expect(result.copied).toBe(2);
    expect(result.failures).toEqual([]);
    expect(result.skipped).toBe(2);
  });

  it("picked files: a file over the per-file cap fails by name without being read (EXP4-13)", async () => {
    const result = await copyPickedMarkdownFiles(
      [picked("ok.md"), picked("huge.md", MARKDOWN_IMPORT_MAX_FILE_BYTES + 1)],
      "target",
    );
    expect(result.copied).toBe(1);
    expect(result.failures).toEqual(["huge.md"]);
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);
  });

  it("picked files: the count cap stops copying and counts the rest as skipped (EXP4-13)", async () => {
    const many = Array.from({ length: MARKDOWN_IMPORT_MAX_FILES + 2 }, (_, i) => picked(`f-${i}.md`));
    const result = await copyPickedMarkdownFiles(many, "target");
    expect(result.copied).toBe(MARKDOWN_IMPORT_MAX_FILES);
    expect(result.skipped).toBe(2);
    expect(result.failures).toEqual([]);
  });

  it("picked files: the total byte cap refuses files past the budget (EXP4-13)", async () => {
    const tenMiB = 10 * 1024 * 1024;
    const files = Array.from({ length: 11 }, (_, i) => picked(`big-${i}.md`, tenMiB));
    const result = await copyPickedMarkdownFiles(files, "target");
    expect(result.copied).toBe(10);
    expect(result.failures).toEqual(["big-10.md"]);
  });

  it("recursive copy: hidden and unsupported entries count as skipped (DA-6 IMP-05)", async () => {
    mocks.readDir.mockResolvedValue([
      { name: "ok.md", isDirectory: false, isFile: true, isSymlink: false },
      { name: ".secret.md", isDirectory: false, isFile: true, isSymlink: false },
      { name: "arsip.zip", isDirectory: false, isFile: true, isSymlink: false },
    ]);
    mocks.exists.mockResolvedValue(false);
    const result = await copyMarkdownFilesRecursively("src", "target");
    expect(result.copied).toBe(1);
    expect(result.skipped).toBe(2);
  });
});

// DA-12-06 (G-F2-6 W5): the import report names what was skipped
// and why (per-file reasons, not just a count); a colliding name
// with different bytes lands on a suffixed copy counted as renamed;
// a colliding name with identical bytes is already imported and
// must not mint a duplicate. The skipped/renamed counts feed the
// toast through importRenamedDesc (both catalogs).
describe("markdown import skip report and idempotency (DA-12-06)", () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const EN = JSON.parse(readFileSync(join(HERE, "..", "..", "..", "..", "..", "messages", "en.json"), "utf8"));
  const ZH = JSON.parse(readFileSync(join(HERE, "..", "..", "..", "..", "..", "messages", "zh.json"), "utf8"));

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.copyFile.mockResolvedValue(undefined);
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.readFile.mockRejectedValue(new Error("readFile not mocked"));
  });

  it("recursive copy: identical bytes at the plain target skip as identical without copying", async () => {
    mocks.readDir.mockResolvedValue([
      { name: "notes.md", isDirectory: false, isFile: true, isSymlink: false },
    ]);
    mocks.exists.mockImplementation(async (path: string) => path === "target/notes.md");
    mocks.readFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
    const result = await copyMarkdownFilesRecursively("src", "target");
    expect(result.copied).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.skippedFiles).toEqual([{ name: "notes.md", reason: "identical" }]);
    expect(result.renamed).toBe(0);
    expect(mocks.copyFile).not.toHaveBeenCalled();
  });

  it("recursive copy: different bytes at the plain target land on a suffixed copy counted as renamed", async () => {
    mocks.readDir.mockResolvedValue([
      { name: "notes.md", isDirectory: false, isFile: true, isSymlink: false },
    ]);
    mocks.exists.mockImplementation(async (path: string) => path === "target/notes.md");
    mocks.readFile.mockImplementation(async (path: string) =>
      path === "src/notes.md" ? new Uint8Array([1, 2, 3]) : new Uint8Array([9]),
    );
    const result = await copyMarkdownFilesRecursively("src", "target");
    expect(result.copied).toBe(1);
    expect(result.renamed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(mocks.copyFile).toHaveBeenCalledWith("src/notes.md", "target/notes (1).md");
  });

  it("recursive copy: skipped entries carry per-file reasons", async () => {
    mocks.readDir.mockResolvedValue([
      { name: "ok.md", isDirectory: false, isFile: true, isSymlink: false },
      { name: ".secret.md", isDirectory: false, isFile: true, isSymlink: false },
      { name: "arsip.zip", isDirectory: false, isFile: true, isSymlink: false },
    ]);
    mocks.exists.mockResolvedValue(false);
    const result = await copyMarkdownFilesRecursively("src", "target");
    expect(result.copied).toBe(1);
    expect(result.skippedFiles).toEqual([
      { name: ".secret.md", reason: "hidden" },
      { name: "arsip.zip", reason: "unsupported-type" },
    ]);
  });

  it("picked files: identical bytes skip as identical; different bytes rename", async () => {
    mocks.exists.mockImplementation(async (path: string) => path === "target/notes.md");
    mocks.readFile.mockResolvedValue(new Uint8Array(3));
    const identical = await copyPickedMarkdownFiles([picked("notes.md")], "target");
    expect(identical.copied).toBe(0);
    expect(identical.skippedFiles).toEqual([{ name: "notes.md", reason: "identical" }]);
    expect(mocks.writeFile).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.exists.mockImplementation(async (path: string) => path === "target/notes.md");
    mocks.readFile.mockResolvedValue(new Uint8Array([9, 9, 9]));
    const different = await copyPickedMarkdownFiles([picked("notes.md")], "target");
    expect(different.copied).toBe(1);
    expect(different.renamed).toBe(1);
    expect(mocks.writeFile).toHaveBeenCalledWith(
      "target/notes (1).md",
      expect.any(Uint8Array),
    );
  });

  it("picked files: the count cap skip carries the count-cap reason", async () => {
    const many = Array.from({ length: MARKDOWN_IMPORT_MAX_FILES + 1 }, (_, i) => picked(`f-${i}.md`));
    const result = await copyPickedMarkdownFiles(many, "target");
    expect(result.copied).toBe(MARKDOWN_IMPORT_MAX_FILES);
    expect(result.skipped).toBe(1);
    expect(result.skippedFiles).toEqual([{ name: `f-${MARKDOWN_IMPORT_MAX_FILES}.md`, reason: "count-cap" }]);
  });

  it("the renamed toast copy exists in both catalogs", () => {
    expect(EN.article.file.toolbar.importRenamedDesc).toContain("{count}");
    expect(EN.article.file.toolbar.importRenamedDesc).toContain("{renamed}");
    expect(EN.article.file.toolbar.importRenamedDesc).toContain("{skipped}");
    expect(ZH.article.file.toolbar.importRenamedDesc).toContain("{count}");
    expect(ZH.article.file.toolbar.importRenamedDesc).toContain("{renamed}");
    expect(ZH.article.file.toolbar.importRenamedDesc).toContain("{skipped}");
  });
});

// DA-4 (IMP-03) static pins: document conversion and Notion
// import must not reach the path-shaped dialog in web mode; the
// file-actions handlers show the explicit marker and the hook
// callbacks guard themselves as defense in depth. Runtime proof
// belongs to the post-deploy browser rerun.
describe("markdown import web gate (IMP-03)", () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const HOOK = readFileSync(join(HERE, "use-markdown-import.ts"), "utf8");
  const ACTIONS = readFileSync(join(HERE, "file-actions.tsx"), "utf8");
  const EN = JSON.parse(readFileSync(join(HERE, "..", "..", "..", "..", "..", "messages", "en.json"), "utf8"));
  const ZH = JSON.parse(readFileSync(join(HERE, "..", "..", "..", "..", "..", "messages", "zh.json"), "utf8"));

  it("both hook callbacks return before the dialog in web mode", () => {
    for (const marker of ["const importNotionZip", "const convertDocumentsToMarkdown"]) {
      const start = HOOK.indexOf(marker);
      expect(start).toBeGreaterThanOrEqual(0);
      const fn = HOOK.slice(start, HOOK.indexOf("platform.dialog.open", start));
      expect(fn).toContain("if (!checkIsTauri())");
    }
  });

  it("the file-actions handlers gate with the explicit marker", () => {
    expect(ACTIONS).toContain("onConvertDocuments={handleConvertDocuments}");
    expect(ACTIONS).toContain("onImportNotion={handleImportNotion}");
    expect(ACTIONS).toContain("t('importUnavailableWeb')");
  });

  it("the marker copy exists in both catalogs", () => {
    expect(EN.article.file.toolbar.importUnavailableWeb).toBeTruthy();
    expect(EN.article.file.toolbar.importUnavailableWebDesc).toBeTruthy();
    expect(ZH.article.file.toolbar.importUnavailableWeb).toBeTruthy();
    expect(ZH.article.file.toolbar.importUnavailableWebDesc).toBeTruthy();
  });
});
