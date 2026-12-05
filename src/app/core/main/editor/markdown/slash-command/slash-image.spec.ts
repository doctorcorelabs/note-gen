// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Behavior specs for D1: the slash Image command in web mode must
// pick through the input-element picker (not the File System Access
// picker, which browser automation cannot drive), must pick BEFORE
// deleting the slash trigger so a cancelled pick leaves "/image"
// intact, and must restore the trigger text when the upload fails
// after the range was deleted. Platform, picker, upload, and toast
// are mocked; the editor is a minimal chain stub.
//
// Run: `pnpm vitest run --project unit src/app/core/main/editor/markdown/slash-command/slash-image.spec.ts`

import React from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// suggestion.tsx carries JSX without a React import (Next uses the
// automatic runtime); the unit transform emits React.createElement,
// so expose React globally before the module loads.
(globalThis as Record<string, unknown>).React = React;

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  checkIsTauri: vi.fn(),
  pickLocalImageFile: vi.fn(),
  handleImageUpload: vi.fn(),
  placeholderRemove: vi.fn(),
  placeholderPosition: vi.fn(() => 5),
}));

vi.mock("@/lib/platform", () => ({
  platform: {
    dialog: { open: vi.fn(), openFiles: vi.fn() },
    fs: { readFile: vi.fn() },
  },
}));

vi.mock("@/lib/check", () => ({
  checkIsTauri: mocks.checkIsTauri,
  isMobileDevice: vi.fn(() => false),
}));

vi.mock("@/hooks/use-toast", () => ({ toast: mocks.toast }));

vi.mock("@/lib/image-handler", () => ({
  handleImageUpload: mocks.handleImageUpload,
}));

vi.mock("@/stores/article", () => ({
  default: { getState: () => ({ activeFilePath: "Folder Demo/note.md" }) },
}));

vi.mock("@/lib/workspace", () => ({
  getWorkspacePath: vi.fn(async () => ""),
  isAbsoluteFsPath: vi.fn(() => false),
}));

vi.mock("@/lib/image-picker", () => ({
  pickLocalImageFile: mocks.pickLocalImageFile,
  pickImagesFromPhotoLibrary: vi.fn(async () => []),
}));

vi.mock("../async-editor-operations", () => ({
  createUploadPlaceholder: vi.fn(() => ({
    position: mocks.placeholderPosition,
    remove: mocks.placeholderRemove,
  })),
}));

let suggestionItems: typeof import("./suggestion").suggestionItems;

beforeAll(async () => {
  ({ suggestionItems } = await import("./suggestion"));
});

function imageItem() {
  const item = suggestionItems().find((candidate) => candidate.searchTerms?.includes("picture"));
  if (!item) throw new Error("Image slash item not found");
  return item;
}

function stubEditor() {
  const chain: Record<string, unknown> = {};
  const self = () => chain;
  for (const method of ["focus", "deleteRange", "insertContentAt"]) {
    chain[method] = vi.fn(self);
  }
  chain.run = vi.fn(() => true);
  const editor = {
    isDestroyed: false,
    state: {
      doc: {
        content: { size: 100 },
        textBetween: vi.fn(() => "/image"),
      },
    },
    chain: () => chain,
  };
  return { editor: editor as never, chain };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkIsTauri.mockReturnValue(false);
  mocks.placeholderPosition.mockReturnValue(5);
});

describe("slash Image command (D1)", () => {
  it("web mode: cancelled pick leaves the slash text intact", async () => {
    mocks.pickLocalImageFile.mockResolvedValue(null);
    const { editor, chain } = stubEditor();
    await imageItem().command({ editor, range: { from: 5, to: 11 } as never });
    expect(mocks.pickLocalImageFile).toHaveBeenCalled();
    expect(chain.deleteRange).not.toHaveBeenCalled();
    expect(mocks.handleImageUpload).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("web mode: picked file is uploaded and inserted as an image block", async () => {
    const file = { name: "b-3.png" } as File;
    mocks.pickLocalImageFile.mockResolvedValue(file);
    mocks.handleImageUpload.mockResolvedValue({
      src: "/api/workspace/media/Folder%20Demo/assets/uuid.png",
      relativePath: "assets/uuid.png",
      useImageHosting: false,
    });
    const { editor, chain } = stubEditor();
    await imageItem().command({ editor, range: { from: 5, to: 11 } as never });
    expect(chain.deleteRange).toHaveBeenCalledWith({ from: 5, to: 11 });
    expect(mocks.handleImageUpload).toHaveBeenCalledWith(file, "Folder Demo/note.md");
    expect(chain.insertContentAt).toHaveBeenCalledWith(5, {
      type: "image",
      attrs: {
        src: "/api/workspace/media/Folder%20Demo/assets/uuid.png",
        alt: "b-3.png",
        relativeSrc: "assets/uuid.png",
      },
    });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("web mode: upload failure restores the slash text and toasts", async () => {
    const file = { name: "b-3.png" } as File;
    mocks.pickLocalImageFile.mockResolvedValue(file);
    mocks.handleImageUpload.mockRejectedValue(new Error("boom"));
    const { editor, chain } = stubEditor();
    await imageItem().command({ editor, range: { from: 5, to: 11 } as never });
    expect(chain.deleteRange).toHaveBeenCalledWith({ from: 5, to: 11 });
    expect(chain.insertContentAt).toHaveBeenCalledWith(5, "/image");
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Failed to insert image" }),
    );
  });

  it("web mode: never calls the File System Access picker", async () => {
    mocks.pickLocalImageFile.mockResolvedValue(null);
    const { editor } = stubEditor();
    await imageItem().command({ editor, range: { from: 5, to: 11 } as never });
    const { platform } = await import("@/lib/platform");
    expect(platform.dialog.openFiles).not.toHaveBeenCalled();
  });
});
