// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// G30 (DA-10-F21, DA-21-07): the same payload list is run against
// the shared sanitizer in both modes: stripMediaSources false (the
// footer path in markdown-export.ts, which resolves images after
// sanitizing) and true (the advanced path in export-document.ts,
// which re-embeds images as data URIs afterwards). Both production
// call sites delegate to sanitizeExportFragment, so one payload
// list proves both paths.
//
// The unit project runs in a node environment with no DOM, so this
// spec parses well-formed HTML with a minimal fake DOM that
// implements only the surface the sanitizer uses: querySelectorAll
// (comma-separated tag lists and *), closest(tag), tagName,
// attributes, removeAttribute, remove, and innerHTML. Payloads are
// well-formed HTML, which the fake and a browser parse identically.

import { describe, expect, it } from 'vitest'
import { isDangerousExportUrl, sanitizeExportFragment } from './export-sanitize'

const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
])

interface FakeAttribute {
  name: string
  value: string
}

type FakeChild = FakeElement | string

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
}

function collectMatches(
  children: FakeChild[],
  wanted: string[],
  found: FakeElement[],
): void {
  for (const child of children) {
    if (typeof child === 'string') continue
    if (wanted.includes('*') || wanted.includes(child.tagName.toLowerCase())) found.push(child)
    collectMatches(child.children, wanted, found)
  }
}

function findClosestAncestor(
  start: FakeElement,
  selector: string,
): FakeElement | null {
  let current: FakeElement | FakeFragment | null = start
  while (current instanceof FakeElement) {
    if (current.tagName.toLowerCase() === selector.toLowerCase()) return current
    current = current.parent
  }
  return null
}

class FakeElement {
  readonly tagName: string
  readonly attributes: FakeAttribute[] = []
  readonly children: FakeChild[] = []
  parent: FakeElement | FakeFragment | null = null

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  closest(selector: string): FakeElement | null {
    return findClosestAncestor(this, selector)
  }

  remove(): void {
    if (!this.parent) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
  }

  removeAttribute(name: string): void {
    const index = this.attributes.findIndex(
      (attribute) => attribute.name.toLowerCase() === name.toLowerCase(),
    )
    if (index >= 0) this.attributes.splice(index, 1)
  }

  querySelectorAll(selector: string): FakeElement[] {
    const wanted = selector.split(',').map((part) => part.trim().toLowerCase())
    const found: FakeElement[] = []
    collectMatches(this.children, wanted, found)
    return found
  }

  get innerHTML(): string {
    return this.children.map((child) => (typeof child === 'string' ? child : child.outerHTML)).join('')
  }

  get outerHTML(): string {
    const attrs = this.attributes
      .map((attribute) => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`)
      .join('')
    if (VOID_ELEMENTS.has(this.tagName.toLowerCase())) return `<${this.tagName.toLowerCase()}${attrs}>`
    return `<${this.tagName.toLowerCase()}${attrs}>${this.innerHTML}</${this.tagName.toLowerCase()}>`
  }
}

class FakeFragment {
  readonly children: FakeChild[] = []

  querySelectorAll(selector: string): FakeElement[] {
    const wanted = selector.split(',').map((part) => part.trim().toLowerCase())
    const found: FakeElement[] = []
    collectMatches(this.children, wanted, found)
    return found
  }

  get innerHTML(): string {
    return this.children.map((child) => (typeof child === 'string' ? child : child.outerHTML)).join('')
  }
}

function parseAttributes(source: string): FakeAttribute[] {
  const attributes: FakeAttribute[] = []
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) {
    attributes.push({
      name: match[1],
      value: match[2] ?? match[3] ?? match[4] ?? '',
    })
  }
  return attributes
}

function parseFragment(html: string): FakeFragment {
  const fragment = new FakeFragment()
  const stack: Array<FakeElement | FakeFragment> = [fragment]
  const tagPattern =
    /<!--[\s\S]*?-->|<\/?([A-Za-z][A-Za-z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = tagPattern.exec(html)) !== null) {
    const text = html.slice(lastIndex, match.index)
    if (text) stack[stack.length - 1].children.push(text)
    lastIndex = tagPattern.lastIndex
    const full = match[0]
    if (full.startsWith('<!--')) continue
    const tagName = (match[1] ?? '').toLowerCase()
    if (full.startsWith('</')) {
      const top = stack[stack.length - 1]
      if (top instanceof FakeElement && top.tagName.toLowerCase() === tagName) stack.pop()
      continue
    }
    const element = new FakeElement(tagName)
    element.attributes.push(...parseAttributes(match[2] ?? ''))
    const parent = stack[stack.length - 1]
    parent.children.push(element)
    element.parent = parent
    if (!full.endsWith('/>') && !VOID_ELEMENTS.has(tagName)) stack.push(element)
  }
  const tail = html.slice(lastIndex)
  if (tail) stack[stack.length - 1].children.push(tail)
  return fragment
}

interface PayloadCase {
  name: string
  html: string
  // Expected output for the footer path (stripMediaSources false).
  footer: string
  // Expected output for the advanced path (stripMediaSources true).
  advanced: string
}

function both(expected: string): { footer: string; advanced: string } {
  return { footer: expected, advanced: expected }
}

const PAYLOADS: PayloadCase[] = [
  {
    name: 'removes script elements',
    html: '<script>alert(1)</script><p>ok</p>',
    ...both('<p>ok</p>'),
  },
  {
    name: 'removes style elements outside svg',
    html: '<style>p{color:red}</style><p>ok</p>',
    ...both('<p>ok</p>'),
  },
  {
    name: 'keeps the mermaid style element inside svg',
    html: '<svg><style>.mermaid{fill:red}</style><circle r="1"></circle></svg>',
    ...both('<svg><style>.mermaid{fill:red}</style><circle r="1"></circle></svg>'),
  },
  {
    name: 'removes iframe, object and embed elements',
    html: '<iframe src="https://example.com"></iframe><object data="x.swf"></object><embed src="x.swf"><p>ok</p>',
    ...both('<p>ok</p>'),
  },
  {
    name: 'removes form elements with their children',
    html: '<form action="https://example.com"><input type="text"></form><p>ok</p>',
    ...both('<p>ok</p>'),
  },
  {
    name: 'removes link, base and meta elements',
    html: '<link rel="stylesheet" href="https://example.com/x.css"><base href="https://example.com"><meta charset="utf-8"><p>ok</p>',
    ...both('<p>ok</p>'),
  },
  {
    name: 'removes audio, video and source elements',
    html: '<video src="x.mp4"></video><audio src="x.mp3"></audio><source src="x.mp4"><p>ok</p>',
    ...both('<p>ok</p>'),
  },
  {
    name: 'removes javascript: href',
    html: '<a href="javascript:alert(1)">x</a>',
    ...both('<a>x</a>'),
  },
  {
    name: 'removes mixed-case javascript: href',
    html: '<a href="JaVaScRiPt:alert(1)">x</a>',
    ...both('<a>x</a>'),
  },
  {
    name: 'removes tab-obfuscated javascript: href',
    html: '<a href="java\tscript:alert(1)">x</a>',
    ...both('<a>x</a>'),
  },
  {
    name: 'removes leading-space javascript: href',
    html: '<a href="  javascript:alert(1)">x</a>',
    ...both('<a>x</a>'),
  },
  {
    name: 'removes vbscript: href',
    html: '<a href="vbscript:msgbox(1)">x</a>',
    ...both('<a>x</a>'),
  },
  {
    name: 'removes data:text/html href',
    html: '<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>',
    ...both('<a>x</a>'),
  },
  {
    name: 'keeps safe https href',
    html: '<a href="https://example.com/x">x</a>',
    ...both('<a href="https://example.com/x">x</a>'),
  },
  {
    name: 'keeps relative href',
    html: '<a href="/notes/abc">x</a>',
    ...both('<a href="/notes/abc">x</a>'),
  },
  {
    name: 'removes on* attributes',
    html: '<p onclick="alert(1)" onmouseover="alert(2)">x</p>',
    ...both('<p>x</p>'),
  },
  {
    name: 'keeps svg but removes on* inside it',
    html: '<svg><circle r="1" onclick="alert(1)"></circle></svg>',
    ...both('<svg><circle r="1"></circle></svg>'),
  },
  {
    name: 'removes javascript: xlink:href inside svg',
    html: '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>',
    ...both('<svg><a><text>x</text></a></svg>'),
  },
  {
    name: 'keeps safe xlink:href inside svg',
    html: '<svg><a xlink:href="https://example.com"><text>x</text></a></svg>',
    ...both('<svg><a xlink:href="https://example.com"><text>x</text></a></svg>'),
  },
  {
    name: 'img with safe src: footer keeps it, advanced strips it',
    html: '<img src="https://example.com/a.png" alt="a">',
    footer: '<img src="https://example.com/a.png" alt="a">',
    advanced: '<img alt="a">',
  },
  {
    name: 'img with javascript: src is removed by both paths',
    html: '<img src="javascript:alert(1)" alt="a">',
    ...both('<img alt="a">'),
  },
  {
    name: 'img with raster data: src: footer keeps it (EXP4-07), advanced strips it',
    html: '<img src="data:image/png;base64,AAAA" alt="a">',
    footer: '<img src="data:image/png;base64,AAAA" alt="a">',
    advanced: '<img alt="a">',
  },
  {
    name: 'srcset: footer keeps it, advanced strips it',
    html: '<img srcset="https://example.com/a.png 1x, https://example.com/b.png 2x" src="https://example.com/a.png">',
    footer: '<img srcset="https://example.com/a.png 1x, https://example.com/b.png 2x" src="https://example.com/a.png">',
    advanced: '<img>',
  },
  {
    name: 'img onerror is removed, safe src kept by footer only',
    html: '<img src="https://example.com/a.png" onerror="alert(1)">',
    footer: '<img src="https://example.com/a.png">',
    advanced: '<img>',
  },
  {
    name: 'removes style attribute with expression()',
    html: '<p style="width:expression(alert(1))">x</p>',
    ...both('<p>x</p>'),
  },
  {
    name: 'removes style attribute with javascript: url()',
    html: '<p style="background:url(javascript:alert(1))">x</p>',
    ...both('<p>x</p>'),
  },
  {
    name: 'keeps safe style attribute (KaTeX strut)',
    html: '<span class="strut" style="height:0.4306em"></span>',
    ...both('<span class="strut" style="height:0.4306em"></span>'),
  },
  {
    name: 'keeps math but removes on* inside it',
    html: '<math><mi onclick="alert(1)">x</mi></math>',
    ...both('<math><mi>x</mi></math>'),
  },
  {
    name: 'removes javascript: poster by both paths',
    html: '<div poster="javascript:alert(1)">x</div>',
    ...both('<div>x</div>'),
  },
  {
    name: 'poster with safe src: footer keeps it, advanced strips it',
    html: '<div poster="https://example.com/p.png">x</div>',
    footer: '<div poster="https://example.com/p.png">x</div>',
    advanced: '<div>x</div>',
  },
]

describe('isDangerousExportUrl', () => {
  it.each([
    ['javascript:alert(1)', true],
    ['JaVaScRiPt:alert(1)', true],
    ['java\tscript:alert(1)', true],
    ['  javascript:alert(1)', true],
    ['vbscript:msgbox(1)', true],
    ['data:text/html;base64,PHNjcmlwdD4=', true],
    ['https://example.com/x', false],
    ['/notes/abc', false],
    ['data:image/png;base64,AAAA', false],
  ])('%s -> %s', (value, expected) => {
    expect(isDangerousExportUrl(value)).toBe(expected)
  })
})

describe('sanitizeExportFragment (G30 shared export sanitizer)', () => {
  for (const stripMediaSources of [false, true] as const) {
    const modeName = stripMediaSources
      ? 'advanced path (stripMediaSources true)'
      : 'footer path (stripMediaSources false)'
    describe(modeName, () => {
      for (const payload of PAYLOADS) {
        it(payload.name, () => {
          const fragment = parseFragment(payload.html)
          sanitizeExportFragment(fragment as unknown as DocumentFragment, { stripMediaSources })
          expect(fragment.innerHTML).toBe(stripMediaSources ? payload.advanced : payload.footer)
        })
      }
    })
  }
})
