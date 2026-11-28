/**
 * Syntax highlighting for everything tree-sitter (OpenTUI's bundled grammars) doesn't cover:
 * highlight.js grammars via lowlight → HAST → OpenTUI StyledText. Also splits heredocs out of shell
 * commands so an embedded script is highlighted as its own language.
 */
import { SYN, themeEpoch } from "./theme"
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
  const key = themeEpoch() + "\0" + lang + "\0" + code // colors change with the terminal's theme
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

/** highlight.js class → color (from the terminal-derived palette), merged into the app's SyntaxStyle. */
export function hljsStyles(): Record<string, [string, { bold?: boolean; italic?: boolean; underline?: boolean }?]> {
  const c = SYN
  return {
    "hljs-keyword": [c.keyword], "hljs-built_in": [c.func], "hljs-type": [c.type], "hljs-literal": [c.number],
    "hljs-number": [c.number], "hljs-string": [c.string], "hljs-regexp": [c.escape], "hljs-subst": [c.default],
    "hljs-symbol": [c.number], "hljs-variable": [c.param], "hljs-template-variable": [c.param], "hljs-params": [c.param],
    "hljs-title": [c.func], "function_": [c.func], "class_": [c.type], "hljs-comment": [c.comment, { italic: true }],
    "hljs-doctag": [c.comment], "hljs-meta": [c.operator], "hljs-attr": [c.attr], "hljs-attribute": [c.attr],
    "hljs-name": [c.tag], "hljs-tag": [c.operator], "hljs-selector-tag": [c.keyword], "hljs-selector-class": [c.type],
    "hljs-selector-id": [c.func], "hljs-property": [c.default], "hljs-operator": [c.operator], "hljs-punctuation": [c.operator],
    "hljs-section": [c.heading, { bold: true }], "hljs-bullet": [c.operator], "hljs-quote": [c.comment, { italic: true }],
    "hljs-emphasis": [c.default, { italic: true }], "hljs-strong": [c.heading, { bold: true }], "hljs-link": [c.link, { underline: true }],
    "hljs-addition": [c.added], "hljs-deletion": [c.removed], "hljs-code": [c.string], "hljs-char.escape_": [c.escape],
    "hljs-meta-keyword": [c.keyword], "hljs-meta-string": [c.string],
  }
}
