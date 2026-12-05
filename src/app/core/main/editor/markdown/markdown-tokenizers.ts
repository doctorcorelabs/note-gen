import { getExtensionField, type AnyExtension, type MarkdownTokenizer } from '@tiptap/core'
import { ColorHighlight, TextColor } from './color-marks'
import { TaskList } from '@tiptap/extension-list'
import { MarkdownOrderedList } from './markdown-ordered-list'
import Underline from '@tiptap/extension-underline'
import { wikiMetadataTokenizer } from './wiki-metadata-tokenizer'
import { Lexer, type Marked, type MarkedOptions, type Token, type Tokenizer, type TokenizerExtension, type Tokens } from 'marked'
import { createCjkMarkdownLexer } from '@/lib/markdown/cjk-emphasis'

// Shared inline-math dollar guard (P1-3): content must not start or
// end with whitespace and the closer must not be followed by a
// digit, so plain-text amounts like "harga $5 dan $10" stay text.
// The tokenizer and the editor input rule share this one pattern.
export const INLINE_MATH_DOLLAR_SOURCE = String.raw`\$([^\s$\n](?:[^$\n]*?[^\s$\n])?)\$(?!\d)`

export const INLINE_MATH_INPUT_RULE_RE = new RegExp(
  String.raw`(?<![\\$])${INLINE_MATH_DOLLAR_SOURCE}$`,
)

const INLINE_MATH_TOKENIZE_RE = new RegExp(
  String.raw`^(?:${INLINE_MATH_DOLLAR_SOURCE}|\\\(([^\n]+?)\\\))`,
)

export const inlineMathTokenizer: MarkdownTokenizer = {
  name: 'inline_math',
  level: 'inline',
  start: src => {
    let dollarIndex = src.indexOf('$')
    while (dollarIndex > 0 && src[dollarIndex - 1] === '\\') {
      dollarIndex = src.indexOf('$', dollarIndex + 1)
    }
    const bracketIndex = src.indexOf('\\(')
    if (dollarIndex === -1) return bracketIndex
    if (bracketIndex === -1) return dollarIndex
    return Math.min(dollarIndex, bracketIndex)
  },
  tokenize: src => {
    const match = INLINE_MATH_TOKENIZE_RE.exec(src)
    if (!match) return undefined
    return {
      type: 'inline_math',
      raw: match[0],
      content: match[1] ?? match[2] ?? '',
      // Formula source is opaque to Markdown, including LaTeX's own brackets.
      tokens: [],
    }
  },
}

export const blockMathTokenizer: MarkdownTokenizer = {
  name: 'block_math',
  level: 'block',
  start: src => {
    const dollarIndex = src.indexOf('$$')
    const bracketIndex = src.indexOf('\\[')
    if (dollarIndex === -1) return bracketIndex
    if (bracketIndex === -1) return dollarIndex
    return Math.min(dollarIndex, bracketIndex)
  },
  tokenize: src => {
    const match = /^(?:\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\])/.exec(src)
    if (!match) return undefined
    return {
      type: 'block_math',
      raw: match[0],
      content: (match[1] ?? match[2] ?? '').trim(),
      tokens: [],
    }
  },
}

const mermaidDiagramAliases = [
  ['flowchart', ['flowchart', 'flowchart-v2', 'graph', 'td', 'graph TD', 'graph BT', 'graph LR', 'graph RL']],
  ['sequence', ['sequence', 'sequenceDiagram']],
  ['classDiagram', ['class', 'classDiagram']],
  ['stateDiagram', ['state', 'stateDiagram', 'stateDiagram-v2']],
  ['er', ['er', 'erDiagram']],
  ['gantt', ['gantt']],
  ['pie', ['pie']],
  ['journey', ['journey', 'gitGraph']],
] as const

export function detectMermaidDiagramType(code: string): string {
  const trimmed = code.trimStart()
  const newlineIndex = trimmed.indexOf('\n')
  const firstLine = (newlineIndex === -1 ? trimmed : trimmed.slice(0, newlineIndex))
    .trimEnd()
    .toLowerCase()
  for (const [type, aliases] of mermaidDiagramAliases) {
    if (aliases.some(alias => firstLine.startsWith(alias) || firstLine === alias)) {
      return type
    }
  }
  return 'flowchart'
}

export const mermaidTokenizer: MarkdownTokenizer = {
  name: 'mermaid',
  level: 'block',
  start: src => {
    const match = src.match(/^```mermaid\r?\n/)
    return match ? (match.index ?? -1) : -1
  },
  tokenize: src => {
    const match = /^```mermaid\r?\n([\s\S]*?)\r?\n```/.exec(src)
    if (!match) return undefined
    const code = match[1]
    return {
      type: 'mermaid',
      raw: match[0],
      content: code,
      attrs: { type: detectMermaidDiagramType(code) },
      tokens: [],
    }
  },
}

function requireTokenizer(extension: AnyExtension): MarkdownTokenizer {
  const tokenizer = getExtensionField<MarkdownTokenizer | undefined>(extension, 'markdownTokenizer')
  if (!tokenizer) throw new Error(`Markdown tokenizer is unavailable: ${extension.name}`)
  return tokenizer
}

// MarkdownManager registers flatten(baseExtensions) in declaration order, rather
// than the priority-sorted schema order. Marked tries later registrations first.
const markdownTokenizers: readonly MarkdownTokenizer[] = [
  requireTokenizer(MarkdownOrderedList),
  requireTokenizer(TaskList),
  requireTokenizer(ColorHighlight),
  requireTokenizer(TextColor),
  requireTokenizer(Underline),
  inlineMathTokenizer,
  blockMathTokenizer,
  mermaidTokenizer,
  wikiMetadataTokenizer,
]

export const MARKDOWN_TOKENIZER_NAMES = markdownTokenizers.map(tokenizer => tokenizer.name)

// D3: note file names routinely contain spaces ("Catatan 1.md"), but
// CommonMark (and marked's built-in link tokenizer) rejects a bare
// destination with a space, so "[text](Catatan 1.md)" lexed as plain
// text and the editor showed raw markdown after reload. This override
// runs before the built-in tokenizer: when the built-in link pattern
// matches, return false so the original handles the link; otherwise
// accept a destination with spaces (plus an optional title) and emit
// a normal `link` token, so the editor parses it into a clickable
// link mark on load. The label scan also tolerates bracket characters
// in the display text, so a serialized link whose text contains
// markdown ("[a]b](u.md)") reads back as the same link instead of
// nested invalid markdown. Registered on the shared Marked instance
// (not in markdownTokenizers), so it applies to the worker lexer, the
// editor manager fallback, and the export manager alike.
const LOOSE_LINK_OUTPUT_REPLACE_RE = /\\([\[\]])/g
const LOOSE_LINK_DOUBLE_TITLE_RE = /\s+"((?:\\.|[^"\\])*)"\s*$/
const LOOSE_LINK_SINGLE_TITLE_RE = /\s+'((?:\\.|[^'\\])*)'\s*$/
const LOOSE_LINK_PAREN_TITLE_RE = /\s+\(((?:\\.|[^)\\])*)\)\s*$/

function findLooseLinkClose(src: string, start: number): number {
  let depth = 0
  for (let index = start; index < src.length; index++) {
    const char = src[index]
    if (char === '\\') {
      index++
      continue
    }
    if (char === '\n') return -1
    if (char === '(') depth++
    else if (char === ')') {
      if (depth === 0) return index
      depth--
    }
  }
  return -1
}

function looseLinkTokenizer(this: Tokenizer, src: string): Tokens.Link | Tokens.Image | false {
  // Images share the built-in link tokenizer ("![alt](src)"), so the
  // loose form must emit an `image` token for them instead of letting
  // the "!" fall through as text and the rest parse as a link.
  const isImage = src.charCodeAt(0) === 33 // "!"
  const contentStart = isImage ? 1 : 0
  if (src[contentStart] !== '[') return false
  // The built-in tokenizer owns every link it accepts; only step in
  // for the shapes it rejects (bare destinations with spaces).
  if (this.rules.inline.link.exec(src)) return false
  // Try each "](" opener left to right on this line: the first one
  // that yields a valid destination wins, so "[a](b.md) and [c](d.md)"
  // still lexes as two links and a "](" inside the display text falls
  // through to the later opener.
  const lineEnd = src.indexOf('\n')
  for (let openIndex = src.indexOf('](', contentStart + 1); openIndex !== -1; openIndex = src.indexOf('](', openIndex + 1)) {
    if (lineEnd !== -1 && openIndex > lineEnd) return false
    const label = src.slice(contentStart + 1, openIndex)
    const insideStart = openIndex + 2
    const closeIndex = findLooseLinkClose(src, insideStart)
    if (closeIndex === -1) continue
    const inside = src.slice(insideStart, closeIndex)
    const trimmedInside = inside.trim()
    if (!trimmedInside || trimmedInside.startsWith('<')) continue
    const titleMatch = LOOSE_LINK_DOUBLE_TITLE_RE.exec(inside)
      ?? LOOSE_LINK_SINGLE_TITLE_RE.exec(inside)
      ?? LOOSE_LINK_PAREN_TITLE_RE.exec(inside)
    const title = titleMatch ? titleMatch[1] : null
    const href = (titleMatch ? inside.slice(0, titleMatch.index) : inside).trim()
    if (!href || /[\x00-\x1f]/.test(href) || href.includes('](')) continue
    const text = label.replace(LOOSE_LINK_OUTPUT_REPLACE_RE, '$1')
    const lexer = this.lexer
    lexer.state.inLink = true
    try {
      return {
        type: isImage ? 'image' : 'link',
        raw: src.slice(0, closeIndex + 1),
        href,
        title,
        text,
        tokens: lexer.inlineTokens(text),
      }
    } finally {
      lexer.state.inLink = false
    }
  }
  return false
}

export function createIsolatedMarkdownLexer(): Marked {
  const isolated = createCjkMarkdownLexer()
  isolated.use({ tokenizer: { link: looseLinkTokenizer } })
  // Tiptap constructs helper lexers without options. They must inherit this
  // isolated instance's extensions, including for nested lists and inline marks.
  isolated.Lexer = class EditorLexer<ParserOutput = string, RendererOutput = string>
    extends Lexer<ParserOutput, RendererOutput> {
    constructor(options?: MarkedOptions<ParserOutput, RendererOutput>) {
      // Marked exposes a generic Lexer constructor for this string-output instance.
      super(options ?? (isolated.defaults as unknown as MarkedOptions<ParserOutput, RendererOutput>))
    }
  }
  return isolated
}

export function createMarkdownLexer(): Marked {
  const isolated = createIsolatedMarkdownLexer()
  const helper = {
    inlineTokens: (source: string) => helperLexer.inlineTokens(source),
    blockTokens: (source: string) => helperLexer.blockTokens(source),
  }

  for (const { name, start, level = 'inline', tokenize } of markdownTokenizers) {
    const extension: TokenizerExtension = {
      name,
      level,
      start: typeof start === 'function'
        ? start
        : typeof start === 'string'
          ? source => source.indexOf(start)
          : source => {
            const result = tokenize(source, [], helper)
            return result && result.raw ? source.indexOf(result.raw) : -1
          },
      tokenizer: (source, tokens) => {
        const result = tokenize(source, tokens, helper)
        if (!result || !result.type) return undefined
        return {
          ...result,
          type: result.type || name,
          raw: result.raw || '',
          tokens: (result.tokens || []) as Token[],
        }
      },
      childTokens: [],
    }
    isolated.use({ extensions: [extension] })
  }
  const helperLexer = new isolated.Lexer()
  return isolated
}
