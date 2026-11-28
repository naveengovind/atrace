/**
 * Syntax highlighting for everything tree-sitter (OpenTUI's bundled grammars) doesn't cover:
 * highlight.js grammars via lowlight → HAST → OpenTUI StyledText. Also splits heredocs out of shell
 * commands so an embedded script is highlighted as its own language.
 */
import { createLowlight, common } from "lowlight"
import { hastToStyledText, type StyledText, type SyntaxStyle } from "@opentui/core"

const lowlight = createLowlight(common)
export const LANGS = new Set(lowlight.listLanguages())

const BY_EXT: Record<string, string> = {
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash", ksh: "bash", envrc: "bash",
  py: "python", pyi: "python", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin",
  swift: "swift", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp", m: "objectivec", mm: "objectivec",
  php: "php", lua: "lua", pl: "perl", r: "r", sql: "sql", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", conf: "ini",
  cfg: "ini", env: "bash", json: "json", jsonl: "json", xml: "xml", html: "xml", htm: "xml", svg: "xml", plist: "xml",
  css: "css", scss: "scss", less: "less", graphql: "graphql", gql: "graphql", mk: "makefile", diff: "diff", patch: "diff",
  ts: "typescript", tsx: "typescript", mts: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  md: "markdown", tf: "ini", prisma: "graphql", vue: "xml", svelte: "xml",
}
const BY_NAME: Record<string, string> = {
  makefile: "makefile", dockerfile: "bash", "justfile": "makefile", ".zshrc": "bash", ".bashrc": "bash", ".profile": "bash",
  ".tmux.conf": "bash", ".gitconfig": "ini", "gemfile": "ruby", "rakefile": "ruby",
}

export function langForPath(path: string | undefined): string | undefined {
  if (!path) return undefined
  const base = path.split("/").pop()!.toLowerCase()
  if (BY_NAME[base]) return BY_NAME[base]
  const ext = base.match(/\.([a-z0-9]+)$/)?.[1]
  return ext ? BY_EXT[ext] : undefined
}

/** Language of a script fed to an interpreter on this command line (heredoc / stdin). */
function langForCommand(line: string): string | undefined {
  if (/\b(python3?|uv run|ipython)\b/.test(line)) return "python"
  if (/\b(node|bun|deno|tsx|ts-node)\b/.test(line)) return "typescript"
  if (/\b(sqlite3|psql|mysql|duckdb|clickhouse)\b/.test(line)) return "sql"
  if (/\bruby\b/.test(line)) return "ruby"
  if (/\bperl\b/.test(line)) return "perl"
  if (/\b(bash|sh|zsh)\b\s*(-s)?\s*(<<|$)/.test(line)) return "bash"
  if (/\bjq\b/.test(line)) return "json"
  return undefined
}

export interface CmdSegment {
  kind: "cmd" | "heredoc"
  text: string
  lang?: string
  label?: string
  path?: string
}

/** Split a shell command into command text and heredoc bodies (with a language guess for each body). */
export function splitHeredocs(cmd: string): CmdSegment[] {
  const lines = cmd.split("\n")
  const out: CmdSegment[] = []
  let buf: string[] = []
  const flush = () => {
    if (buf.length) out.push({ kind: "cmd", text: buf.join("\n"), lang: "bash" })
    buf = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    buf.push(line)
    const m = line.match(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/)
    if (!m) continue
    const delim = m[3]!
    const strip = m[1] === "-"
    let j = i + 1
    const body: string[] = []
    while (j < lines.length && (strip ? lines[j]!.trim() : lines[j]) !== delim) body.push(lines[j++]!)
    if (j >= lines.length) continue // unterminated: leave it as plain command text
    // the file the heredoc is written to: last "> path" / "tee path" before "<<", ignoring fd redirects and /dev/null
    const before = line.slice(0, line.indexOf("<<"))
    const targets = [...before.matchAll(/(?:(?<![0-9&])>>?|\btee\s+(?:-a\s+)?)\s*(['"]?)([^\s'";|&<>]+)\1/g)].map((x) => x[2]!).filter((t) => t !== "/dev/null")
    const target = targets[targets.length - 1]
    const lang = langForPath(target) ?? langForCommand(line)
    flush()
    out.push({ kind: "heredoc", text: body.join("\n"), lang, path: target, label: target ? `→ ${target}` : lang ? `stdin · ${lang}` : "heredoc" })
    // the closing delimiter line ends the heredoc; anything after it on that line is still command text
    const rest = lines[j]!.slice(lines[j]!.indexOf(delim) + delim.length)
    buf = rest.trim() ? [rest] : []
    i = j
  }
  flush()
  // drop a trailing segment that is only the closing delimiter
  return out.filter((s) => s.kind === "heredoc" || s.text.trim())
}

/** Guess a language for tool output we know nothing about. */
export function sniffLang(text: string): string | undefined {
  const t = text.trimStart()
  if ((t.startsWith("{") || t.startsWith("[")) && /[}\]]\s*$/.test(text)) {
    try {
      JSON.parse(text)
      return "json"
    } catch {}
  }
  if (t.startsWith("<?xml") || /^<(!doctype|html|svg)\b/i.test(t)) return "xml"
  if (/^diff --git |^--- \S.*\n\+\+\+ \S/m.test(text) && /^@@ /m.test(text)) return "diff"
  return undefined
}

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
