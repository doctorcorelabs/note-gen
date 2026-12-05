// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Behavior specs for the D3 link round-trip: a note link whose file
// name contains a space ("Catatan 1.md") must serialize to valid
// markdown and parse back into the same clickable link mark, and a
// display text containing markdown must not produce nested invalid
// markdown on reload.
//
// Run: `pnpm vitest run --project unit src/app/core/main/editor/markdown/link-markdown.spec.ts`
// from the repo root.

import type { JSONContent, MarkdownRendererHelpers } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import {
  encodeMarkdownLinkHref,
  escapeMarkdownLinkText,
  renderMarkdownLink,
} from "./link-markdown";

const PLACEHOLDER = "\uE000__TIPTAP_MARKDOWN_PLACEHOLDER__\uE001";

function makeHelpers(renderedChildren: string): MarkdownRendererHelpers {
  return {
    renderChildren: () => renderedChildren,
    wrapInBlock: (_prefix, content) => content,
    indent: (content) => content,
  };
}

function renderLinkMark(href: string, title?: string): string {
  return renderMarkdownLink(
    {
      type: "link",
      attrs: title === undefined ? { href } : { href, title },
      content: [{ type: "text", text: PLACEHOLDER }],
    } as JSONContent,
    makeHelpers(PLACEHOLDER),
  );
}

describe("encodeMarkdownLinkHref (D3)", () => {
  it("percent-encodes a space in a note file name", () => {
    expect(encodeMarkdownLinkHref("Catatan 1.md")).toBe("Catatan%201.md");
  });

  it("keeps an already-encoded href unchanged across repeated saves", () => {
    expect(encodeMarkdownLinkHref("Catatan%201.md")).toBe("Catatan%201.md");
    expect(encodeMarkdownLinkHref(encodeMarkdownLinkHref("Catatan 1.md"))).toBe("Catatan%201.md");
  });

  it("encodes parentheses, hash, and query characters", () => {
    expect(encodeMarkdownLinkHref("a/b c (d).md")).toBe("a/b%20c%20%28d%29.md");
    expect(encodeMarkdownLinkHref("x.md#frag")).toBe("x.md%23frag");
    expect(encodeMarkdownLinkHref("a?b=c")).toBe("a%3Fb=c");
  });

  it("leaves ordinary relative and absolute hrefs alone", () => {
    expect(encodeMarkdownLinkHref("nested/deep-note.md")).toBe("nested/deep-note.md");
    expect(encodeMarkdownLinkHref("https://example.com/a")).toBe("https://example.com/a");
  });
});

describe("escapeMarkdownLinkText (D3)", () => {
  it("escapes brackets and backslashes so the label survives a reload", () => {
    expect(escapeMarkdownLinkText("Catatan [1]")).toBe("Catatan \\[1\\]");
    expect(escapeMarkdownLinkText("a]b")).toBe("a\\]b");
    expect(escapeMarkdownLinkText("a\\b")).toBe("a\\\\b");
  });

  it("leaves plain display text unchanged", () => {
    expect(escapeMarkdownLinkText("Catatan 1")).toBe("Catatan 1");
  });
});

describe("renderMarkdownLink (D3)", () => {
  it("emits an encoded href around the placeholder, like the manager expects", () => {
    const rendered = renderLinkMark("Catatan 1.md");
    expect(rendered).toBe(`[${PLACEHOLDER}](Catatan%201.md)`);
    const [opening, closing] = rendered.split(PLACEHOLDER);
    expect(opening).toBe("[");
    expect(closing).toBe("](Catatan%201.md)");
  });

  it("keeps an already-encoded href stable", () => {
    expect(renderLinkMark("Catatan%201.md")).toBe(`[${PLACEHOLDER}](Catatan%201.md)`);
  });

  it("keeps the title form", () => {
    expect(renderLinkMark("Catatan 1.md", "Judul")).toBe(
      `[${PLACEHOLDER}](Catatan%201.md "Judul")`,
    );
  });

  it("escapes bracket characters in rendered link text", () => {
    const rendered = renderMarkdownLink(
      {
        type: "link",
        attrs: { href: "u.md" },
        content: [{ type: "text", text: "Catatan [1]" }],
      } as JSONContent,
      makeHelpers("Catatan [1]"),
    );
    expect(rendered).toBe("[Catatan \\[1\\]](u.md)");
  });
});
