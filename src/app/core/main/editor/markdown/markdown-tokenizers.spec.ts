// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Behavior specs for the inline math tokenizer guard (P1-3): plain
// text amounts must not become math, while real formulas still do.
// tokenize/start are pure functions; no DOM or network involved.
//
// Run: `pnpm vitest run --project unit src/app/core/main/editor/markdown/markdown-tokenizers.spec.ts`
// from the repo root.

import { describe, expect, it } from "vitest";
import type { Token } from "marked";
import {
  createMarkdownLexer,
  INLINE_MATH_INPUT_RULE_RE,
  inlineMathTokenizer,
} from "./markdown-tokenizers";

const tokenize = (src: string) =>
  inlineMathTokenizer.tokenize(src, [], undefined as never);
const start = (src: string) =>
  typeof inlineMathTokenizer.start === "function"
    ? inlineMathTokenizer.start(src)
    : -1;

describe("inlineMathTokenizer guard (P1-3)", () => {
  it("does not tokenize two plain-text amounts on one line", () => {
    expect(tokenize("$5 dan $10")).toBeUndefined();
  });

  it("tokenizes a real formula", () => {
    expect(tokenize("$x+1$")?.content).toBe("x+1");
  });

  it("skips escaped dollars in start()", () => {
    expect(start("\\$5$")).toBe(3);
    expect(tokenize("$")).toBeUndefined();
  });

  it("rejects whitespace just inside the delimiters", () => {
    expect(tokenize("$ x$")).toBeUndefined();
    expect(tokenize("$x $")).toBeUndefined();
  });

  it("accepts a single closed amount as the documented residue", () => {
    const token = tokenize("$5$ dan $10");
    expect(token?.raw).toBe("$5$");
    expect(token?.content).toBe("5");
  });

  it("still tokenizes the bracket form", () => {
    expect(tokenize("\\(x+1\\)")?.content).toBe("x+1");
  });
});

describe("INLINE_MATH_INPUT_RULE_RE (P1-3)", () => {
  it("does not fire for plain-text amounts", () => {
    expect(INLINE_MATH_INPUT_RULE_RE.test("harga $5 dan $")).toBe(false);
  });

  it("fires for a real formula", () => {
    expect(INLINE_MATH_INPUT_RULE_RE.test("rumus $x+1$")).toBe(true);
  });

  it("does not fire for an escaped opener or edge whitespace", () => {
    expect(INLINE_MATH_INPUT_RULE_RE.test("a \\$x$")).toBe(false);
    expect(INLINE_MATH_INPUT_RULE_RE.test("$x $")).toBe(false);
    expect(INLINE_MATH_INPUT_RULE_RE.test("$ x$")).toBe(false);
  });
});

// Full registered-lexer path (P1-3 lanjutan, AD-962): the worker and
// the prepared-token load path lex through createMarkdownLexer, not
// through tokenize() directly, so the price guard must hold there too.
describe("createMarkdownLexer inline math (P1-3 lanjutan)", () => {
  const inlineMathRaws = (source: string): string[] => {
    const raws: string[] = [];
    const walk = (tokens: readonly Token[] | undefined) => {
      for (const token of tokens ?? []) {
        if (token.type === "inline_math") {
          raws.push((token as { raw?: string }).raw ?? "");
        }
        walk((token as { tokens?: Token[] }).tokens);
      }
    };
    walk(createMarkdownLexer().lexer(source));
    return raws;
  };

  it("keeps two plain-text amounts as text through the full lexer", () => {
    expect(inlineMathRaws("harga $5 dan $10 ")).toEqual([]);
    expect(inlineMathRaws("$5 dan $10")).toEqual([]);
  });

  it("still lexes a real formula through the full lexer", () => {
    expect(inlineMathRaws("rumus $x+1$ selesai")).toEqual(["$x+1$"]);
  });

  it("keeps the documented single-amount residue only", () => {
    expect(inlineMathRaws("$5$ dan $10")).toEqual(["$5$"]);
  });
});

// Loose inline links (D3): a bare destination with a space, such as a
// note file name ("Catatan 1.md"), is not a CommonMark link, so the
// built-in tokenizer leaves "[text](Catatan 1.md)" as plain text and
// the editor showed raw markdown after reload. The loose tokenizer
// must emit a normal `link` token for those, without disturbing links
// the built-in already handles.
describe("createMarkdownLexer loose links (D3)", () => {
  interface LinkToken {
    type: string;
    href?: string;
    title?: string | null;
    text?: string;
    raw?: string;
  }

  const linkTokens = (source: string): LinkToken[] => {
    const found: LinkToken[] = [];
    const walk = (tokens: readonly Token[] | undefined) => {
      for (const token of tokens ?? []) {
        if (token.type === "link") found.push(token as LinkToken);
        walk((token as { tokens?: Token[] }).tokens);
      }
    };
    walk(createMarkdownLexer().lexer(source));
    return found;
  };

  it("lexes the demo reload case: a relative link with a space in the file name", () => {
    const links = linkTokens(
      "[Catatan ini merujuk ke Catatan 1 untuk isi demo utama.](Catatan 1.md)",
    );
    expect(links).toHaveLength(1);
    expect(links[0].href).toBe("Catatan 1.md");
    expect(links[0].text).toBe("Catatan ini merujuk ke Catatan 1 untuk isi demo utama.");
  });

  it("still leaves ordinary links to the built-in tokenizer", () => {
    expect(linkTokens("[a](Catatan%201.md)")[0]?.href).toBe("Catatan%201.md");
    expect(linkTokens("[a](nested/deep-note.md)")[0]?.href).toBe("nested/deep-note.md");
    expect(linkTokens("[a](<Catatan 1.md>)")[0]?.href).toBe("Catatan 1.md");
  });

  it("keeps an optional title after a spaced destination", () => {
    const links = linkTokens('[a](My Note.md "Judul")');
    expect(links).toHaveLength(1);
    expect(links[0].href).toBe("My Note.md");
    expect(links[0].title).toBe("Judul");
  });

  it("lexes two links on one line as two tokens", () => {
    const links = linkTokens("[a](b c.md) and [d](e f.md)");
    expect(links.map(link => link.href)).toEqual(["b c.md", "e f.md"]);
  });

  it("reads a display text containing brackets back as one link", () => {
    const links = linkTokens("[a]b](u.md)");
    expect(links).toHaveLength(1);
    expect(links[0].text).toBe("a]b");
    expect(links[0].href).toBe("u.md");
  });

  it("defers to the built-in tokenizer when it claims the first opener", () => {
    // "[a](b](u.md)" is ambiguous in CommonMark: the built-in link
    // regex matches with href "b](u.md", so the loose tokenizer never
    // runs and the label cannot be "a](b". Only the built-in behavior
    // is pinned here; display text without "](" round-trips above.
    const links = linkTokens("[a](b](u.md)");
    expect(links).toHaveLength(1);
    expect(links[0].text).toBe("a");
    expect(links[0].href).toBe("b](u.md");
  });

  it("does not turn images or non-links into link tokens", () => {
    expect(linkTokens("[not a link")).toEqual([]);
    expect(linkTokens("[a] (b)")).toEqual([]);
    expect(linkTokens("[a](b c")).toEqual([]);
  });

  it("lexes an image with a space in the file name as an image, not a link", () => {
    const images: Array<{ type: string; href?: string; text?: string }> = [];
    const walk = (tokens: readonly Token[] | undefined) => {
      for (const token of tokens ?? []) {
        if (token.type === "image") images.push(token as { type: string; href?: string; text?: string });
        walk((token as { tokens?: Token[] }).tokens);
      }
    };
    walk(createMarkdownLexer().lexer("![alt](My Image.png)"));
    expect(linkTokens("![alt](My Image.png)")).toEqual([]);
    expect(images).toHaveLength(1);
    expect(images[0].href).toBe("My Image.png");
    expect(images[0].text).toBe("alt");
  });
});
