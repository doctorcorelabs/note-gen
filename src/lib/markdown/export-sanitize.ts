// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// G30 (DA-10-F21, DA-21-07): the single shared sanitizer for both
// HTML export paths. The footer path (markdown-export.ts) and the
// advanced path (export-document.ts) used to sanitize with two
// hand-rolled copies that drifted apart: the footer path validated
// href/src schemes but kept src/srcset/poster, while the advanced
// path stripped src/srcset/poster but left href schemes unchecked,
// so a javascript: link survived the advanced export. Both paths
// now call sanitizeExportFragment with the same payload policy;
// only the media-source handling differs, and that difference is
// deliberate: the footer path resolves images after sanitizing,
// the advanced path re-embeds images as data URIs afterwards.
//
// Deliberate non-removals, with reasons:
// - svg/math elements are kept: mermaid diagrams render as inline
//   SVG and KaTeX emits MathML. The attribute rules below apply
//   inside them (on* stripped, href schemes validated), so an SVG
//   cannot carry script or a javascript: link.
// - style attributes are kept unless they contain dangerous CSS
//   (expression(, javascript:, vbscript:, behavior, -moz-binding,
//   url(javascript:|data:text/html|vbscript:)). KaTeX lays out math
//   with inline strut styles (style="height:0.4306em"), so removing
//   every style attribute would break math rendering in exports.
//   The dangerous-CSS check removes the vector the finding names
//   without that regression.
// - data:image/svg+xml in img src is kept (EXP4-07): an SVG loaded
//   through an img element is inert in modern browsers (scripts
//   inside the SVG do not run in img context).

// DA-6 EXP-06: scheme check for URL attributes in exported HTML.
// Control characters and whitespace are stripped first because URL
// parsers ignore them before reading the scheme, so an obfuscated
// "java\tscript:" must still match.
export function isDangerousExportUrl(value: string) {
  const compacted = value.replace(/[\u0000-\u0020\u007F]/g, '').toLowerCase()
  return compacted.startsWith('javascript:')
    || compacted.startsWith('vbscript:')
    || compacted.startsWith('data:text/html')
}

// Elements removed outright by both export paths. This is the same
// list the advanced path used; the footer path already matched it
// except for audio/video/source/base/meta/form, which it now also
// removes through this shared function.
const DANGEROUS_ELEMENTS =
  'script, style, link, iframe, object, embed, audio, video, source, base, meta, form'

// A style attribute is dropped wholesale when its value contains a
// CSS construct that can execute or exfiltrate: IE expression(),
// javascript:/vbscript: URLs, behavior/-moz-binding bindings, or
// url() wrapping a dangerous scheme. Anything else (KaTeX strut
// heights, mermaid inline styles) is kept.
const DANGEROUS_CSS =
  /expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding|url\s*\(\s*['"]?\s*(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/i

export interface SanitizeExportFragmentOptions {
  // True (advanced path): drop src/srcset/poster outright; the
  // caller re-embeds images as data URIs afterwards. False (footer
  // path): keep them, but only with a safe scheme, because the
  // caller resolves images after sanitizing.
  stripMediaSources: boolean
}

export function sanitizeExportFragment(
  content: DocumentFragment,
  options: SanitizeExportFragmentOptions,
): void {
  content.querySelectorAll(DANGEROUS_ELEMENTS).forEach((element) => {
    // PB3 BUG2-02: mermaid renders its diagram CSS in a style
    // element inside the generated SVG (securityLevel strict; the
    // CSS comes from the mermaid theme, not user text, and raw
    // user svg/style never survives the Streamdown sanitize
    // schema). Removing it would strip all diagram styling.
    if (element.tagName.toLowerCase() === 'style' && element.closest('svg')) return
    element.remove()
  })

  content.querySelectorAll('*').forEach((element) => {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase()
      if (name.startsWith('on')) {
        element.removeAttribute(attribute.name)
        continue
      }
      if (name === 'style' && DANGEROUS_CSS.test(attribute.value)) {
        element.removeAttribute(attribute.name)
        continue
      }
      if (name === 'src' || name === 'srcset' || name === 'poster') {
        // Advanced path: media sources are dropped outright (the
        // caller re-embeds them as data URIs). Footer path: keep
        // them only with a safe scheme.
        if (options.stripMediaSources || isDangerousExportUrl(attribute.value)) {
          element.removeAttribute(attribute.name)
        }
        continue
      }
      if (
        (name === 'href' || name === 'xlink:href')
        && isDangerousExportUrl(attribute.value)
      ) {
        element.removeAttribute(attribute.name)
      }
    }
  })
}
