/**
 * Syntax highlighting for everything tree-sitter (OpenTUI's bundled grammars) doesn't cover:
 * highlight.js grammars via lowlight → HAST → OpenTUI StyledText. Also splits heredocs out of shell
 * commands so an embedded script is highlighted as its own language.
 */
import { createLowlight, common } from "lowlight"
import { hastToStyledText, type StyledText, type SyntaxStyle } from "@opentui/core"

const lowlight = createLowlight(common)
export const LANGS = new Set(lowlight.listLanguages())

export { langForPath, splitHeredocs, sniffLang, type CmdSegment } from "../core/lang"

function normalize(node: any): any {
  if (node.type === "text") return node
  if (node.type === "root") return { type: "element", tagName: "span", properties: {}, children: node.children.map(normalize) }
  const cls = node.properties?.className
  return {
    type: "element", tagName: node.tagName ?? "span",
    properties: cls ? { className: Array.isArray(cls) ? cls.join(" ") : String(cls) } : {},
    children: (node.children ?? []).map(normalize),
  }
}

const cache = new Map<string, StyledText>()
export function highlight(code: string, lang: string, style: SyntaxStyle): StyledText | null {
  if (!LANGS.has(lang)) return null
  const key = lang + "\0" + code
  const hit = cache.get(key)
  if (hit) return hit
  try {
    const st = hastToStyledText(normalize(lowlight.highlight(lang, code)), style)
    if (cache.size > 300) cache.clear()
    cache.set(key, st)
    return st
  } catch {
    return null
  }
}

/** highlight.js class → color, merged into the app's SyntaxStyle. */
export const HLJS_STYLES: Record<string, [string, { bold?: boolean; italic?: boolean; underline?: boolean }?]> = {
  "hljs-keyword": ["#c4b5fd"], "hljs-built_in": ["#93c5fd"], "hljs-type": ["#fcd34d"], "hljs-literal": ["#fdba74"],
  "hljs-number": ["#fdba74"], "hljs-string": ["#a5d6a7"], "hljs-regexp": ["#f9a8d4"], "hljs-subst": ["#e4e4e7"],
  "hljs-symbol": ["#fdba74"], "hljs-variable": ["#fde68a"], "hljs-template-variable": ["#fde68a"], "hljs-params": ["#fde68a"],
  "hljs-title": ["#93c5fd"], "function_": ["#93c5fd"], "class_": ["#fcd34d"], "hljs-comment": ["#71717a", { italic: true }],
  "hljs-doctag": ["#a1a1aa"], "hljs-meta": ["#a1a1aa"], "hljs-attr": ["#fcd34d"], "hljs-attribute": ["#fcd34d"],
  "hljs-name": ["#f9a8d4"], "hljs-tag": ["#a1a1aa"], "hljs-selector-tag": ["#c4b5fd"], "hljs-selector-class": ["#fcd34d"],
  "hljs-selector-id": ["#93c5fd"], "hljs-property": ["#e4e4e7"], "hljs-operator": ["#a1a1aa"], "hljs-punctuation": ["#a1a1aa"],
  "hljs-section": ["#fafafa", { bold: true }], "hljs-bullet": ["#a1a1aa"], "hljs-quote": ["#a1a1aa", { italic: true }],
  "hljs-emphasis": ["#e4e4e7", { italic: true }], "hljs-strong": ["#fafafa", { bold: true }], "hljs-link": ["#93c5fd", { underline: true }],
  "hljs-addition": ["#4ade80"], "hljs-deletion": ["#f87171"], "hljs-code": ["#a5d6a7"], "hljs-char.escape_": ["#f9a8d4"],
  "hljs-meta-keyword": ["#c4b5fd"], "hljs-meta-string": ["#a5d6a7"],
}
