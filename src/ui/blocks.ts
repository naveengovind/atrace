/**
 * Pure "what to show" layer for the observation panel: turns a span into cards of typed blocks.
 * Rendering (OpenTUI markdown / code / diff / image components) lives in DetailView.tsx.
 * Tool formatting keys on the tool's category + the shape of its input, not on one agent's tool names.
 */
import { fmtDur, humanTokens, tildify, toolCategory, toolLabel, type ImageRef } from "../core/format"
import { aggregate, Span, spanDuration, type Usage } from "../core/span"
import { langForPath, sniffLang, splitHeredocs } from "../core/lang"
import { existsSync, readFileSync, statSync } from "node:fs"

export type Block =
  | { k: "md"; text: string; muted?: boolean }
  | { k: "text"; text: string; fg?: string; italic?: boolean }
  | { k: "code"; text: string; ft?: Filetype; lang?: string; numbers?: boolean; offset?: number; wrap?: boolean; label?: string; tone?: "error" | "cmd" }
  | { k: "diff"; diff: string; ft?: Filetype; numbers: boolean; label?: string }
  | { k: "kv"; rows: [string, string, string?][] }
  | { k: "image"; img: ImageRef }
  | { k: "role"; role: string; name?: string; error?: boolean }
  | { k: "todo"; items: { text: string; status: string }[] }
  | { k: "calls"; items: { name: string; summary: string; error?: boolean; id?: string }[] }
  | { k: "more"; text: string }

export interface Card {
  title: string
  tone?: "error"
  blocks: Block[]
}

/** Only filetypes whose tree-sitter parsers ship with OpenTUI (anything else would try a download). */
export type Filetype = "typescript" | "typescriptreact" | "javascript" | "markdown" | "zig"

export function filetypeOf(path: string | undefined): Filetype | undefined {
  const ext = path?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]
  switch (ext) {
    case "ts": case "mts": case "cts": return "typescript"
    case "tsx": return "typescriptreact"
    case "js": case "mjs": case "cjs": case "jsx": case "json": case "jsonc": return "javascript"
    case "md": case "mdx": case "markdown": return "markdown"
    case "zig": return "zig"
  }
  return undefined
}

export interface Limits {
  code: number // max lines per code/diff block
  text: number // max chars of prose
}
export const PREVIEW: Limits = { code: 160, text: 6000 }
export const FULL: Limits = { code: 20000, text: 2_000_000 }

function capLines(s: string, n: number): { text: string; more: number } {
  const lines = s.split("\n")
  return lines.length <= n ? { text: s, more: 0 } : { text: lines.slice(0, n).join("\n"), more: lines.length - n }
}

/** Syntax for a file path: bundled tree-sitter grammar if there is one, else a highlight.js language. */
function syntaxFor(path: string | undefined): { ft?: Filetype; lang?: string } {
  const ft = filetypeOf(path)
  return ft ? { ft } : { lang: langForPath(path) }
}

function code(text: string, L: Limits, o: Omit<Extract<Block, { k: "code" }>, "k" | "text"> = {}): Block[] {
  const { text: t, more } = capLines(text.replace(/\t/g, "  "), L.code)
  const out: Block[] = [{ k: "code", text: t, ...o }]
  if (more) out.push({ k: "more", text: `${more.toLocaleString()} more lines — o to expand` })
  return out
}

/** Over the limit, cut pasted material (largest first) before the person's own words around it. */
function shrinkPastes(text: string, limit: number): { text: string; cut: number } {
  let excess = text.length - limit
  if (excess <= 0) return { text, cut: 0 }
  const re = /(<pasted_content\b[^>]*>)([\s\S]*?)(<\/pasted_content\b[^>]*>)/g
  const bodies = [...text.matchAll(re)].map((m) => m[2]!.length).sort((a, b) => b - a)
  if (!bodies.length) return { text, cut: 0 }
  const cuts = new Map<number, number>() // body length → chars to cut from it (largest first)
  for (const len of bodies) {
    if (excess <= 0) break
    const c = Math.min(excess + 48, Math.max(0, len - 400)) // 48: room for the "… [n more characters]" marker
    if (c > 0 && !cuts.has(len)) cuts.set(len, c), (excess -= c)
  }
  let cut = 0
  const out = text.replace(re, (all, open: string, body: string, close: string) => {
    const c = cuts.get(body.length)
    if (!c) return all
    cuts.delete(body.length)
    cut += c
    return `${open}${body.slice(0, body.length - c)}\n… [${c.toLocaleString()} more characters]\n${close}`
  })
  return { text: out, cut }
}

function prose(text: string, L: Limits, muted = false): Block[] {
  const shrunk = shrinkPastes(text, L.text)
  const src = shrunk.text
  const t = src.length > L.text ? src.slice(0, L.text) : src
  const out: Block[] = [{ k: "md", text: t, muted }]
  const more = shrunk.cut + Math.max(0, src.length - L.text)
  if (more > 0) out.push({ k: "more", text: `${more.toLocaleString()} more characters — o to expand` })
  return out
}

const fileImages = new Map<string, ImageRef | null>()
const IMG_EXT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }

/**
 * Images referenced by path in text ("[Image: source: /path.png]", or a line that is just an image path),
 * loaded from disk when the file still exists. Combined with images embedded in the record, deduplicated.
 */
export function imagesFor(text: string | undefined, embedded: ImageRef[] | undefined): ImageRef[] {
  const out: ImageRef[] = [...(embedded ?? [])]
  if (!text) return out
  const paths = new Set<string>()
  for (const m of text.matchAll(/\[Image(?: #\d+)?:\s*source:\s*([^\]\n]+?)\]/g)) paths.add(m[1]!.trim())
  for (const m of text.matchAll(/^\s*((?:~|\/)[^\n]*?\.(?:png|jpe?g|gif|webp))\s*$/gim)) paths.add(m[1]!.trim())
  for (let p of [...paths].slice(0, 6)) {
    if (p.startsWith("~")) p = (process.env.HOME ?? "") + p.slice(1)
    let ref = fileImages.get(p)
    if (ref === undefined) {
      ref = null
      try {
        const mime = IMG_EXT[p.split(".").pop()!.toLowerCase()]
        if (mime && existsSync(p) && statSync(p).size < 25_000_000) ref = { mime, b64: readFileSync(p).toString("base64") }
      } catch {}
      fileImages.set(p, ref)
    }
    if (ref && !out.some((x) => x.b64.length === ref!.b64.length && x.b64.slice(0, 64) === ref!.b64.slice(0, 64))) out.push(ref)
  }
  return out
}

/** "[image]" is how text flattening marks an image; drop it when the image itself is drawn. */
function dropImageMarkers(text: string, images: unknown[] | undefined): string {
  return images?.length ? text.replace(/^\s*\[image\]\s*$/gm, "").replace(/\n{3,}/g, "\n\n").trim() : text
}

function parseInput(inp: any): any {
  if (typeof inp === "string") {
    try {
      return JSON.parse(inp)
    } catch {
      return inp
    }
  }
  return inp
}

function str(v: any): string | undefined {
  return typeof v === "string" && v ? v : undefined
}
function pick(o: any, keys: string[]): string | undefined {
  for (const k of keys) if (str(o?.[k])) return o[k]
  return undefined
}

// ------------------------------------------------------------------ diffs

/** Minimal line diff (LCS) → unified diff text with one hunk. */
export function unifiedFromStrings(oldS: string, newS: string, path = "file"): string {
  const a = oldS.split("\n"), b = newS.split("\n")
  const lines: string[] = []
  if (a.length * b.length > 250_000) {
    for (const l of a) lines.push("-" + l)
    for (const l of b) lines.push("+" + l)
  } else {
    const n = a.length, m = b.length
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    let i = 0, j = 0
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) (lines.push(" " + a[i]), i++, j++)
      // removals before additions, as git prints them
      else if (i < n && (j >= m || dp[i + 1]![j]! >= dp[i]![j + 1]!)) (lines.push("-" + a[i]), i++)
      else (lines.push("+" + b[j]), j++)
    }
  }
  const oldN = lines.filter((l) => l[0] !== "+").length
  const newN = lines.filter((l) => l[0] !== "-").length
  return `--- a/${path}\n+++ b/${path}\n@@ -1,${oldN} +1,${newN} @@\n${lines.join("\n")}\n`
}

/** Claude structuredPatch hunks → unified diff with real line numbers. */
export function unifiedFromHunks(hunks: any[], path = "file"): string {
  let out = `--- a/${path}\n+++ b/${path}\n`
  for (const h of hunks) {
    out += `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n`
    for (const l of h.lines ?? []) out += l + "\n"
  }
  return out
}

/** Codex/OpenAI apply_patch envelope → one unified diff per file, with computed hunk counts. */
export function unifiedFromApplyPatch(patch: string): { path: string; diff: string; kind: string }[] {
  const files: { path: string; diff: string; kind: string }[] = []
  const sections = patch.split(/^\*\*\* (?=(?:Update|Add|Delete) File: )/m).slice(1)
  for (const sec of sections) {
    const head = sec.match(/^(Update|Add|Delete) File: (.+)$/m)
    if (!head) continue
    const kind = head[1]!, path = head[2]!.trim()
    const body = sec.split("\n").slice(1).filter((l) => !l.startsWith("*** End Patch") && !l.startsWith("*** Move to:"))
    const hunks: string[][] = []
    let cur: string[] | null = null
    for (const l of body) {
      if (l.startsWith("@@")) {
        cur = []
        hunks.push(cur)
      } else if (/^[ +-]/.test(l) || l === "") {
        if (!cur) hunks.push((cur = []))
        cur.push(l === "" ? " " : l)
      }
    }
    let diff = `--- a/${path}\n+++ b/${path}\n`
    let line = 1
    for (const h of hunks) {
      while (h.length && h[h.length - 1] === " ") h.pop()
      if (!h.length) continue
      const oldN = h.filter((l) => l[0] !== "+").length, newN = h.filter((l) => l[0] !== "-").length
      diff += `@@ -${kind === "Add" ? 0 : line},${oldN} +${kind === "Delete" ? 0 : line},${newN} @@\n${h.join("\n")}\n`
      line += Math.max(oldN, newN) + 1
    }
    files.push({ path, diff, kind })
  }
  return files
}

/** True when every hunk header's line counts match its body (raw tool output is often truncated or mixed). */
export function validDiff(d: string): boolean {
  const lines = d.split("\n")
  let i = lines.findIndex((l) => l.startsWith("@@"))
  if (i < 0) return false
  while (i < lines.length) {
    const m = lines[i]!.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/)
    if (!m) {
      if (/^(diff --git|---|\+\+\+|index |new file|deleted file|similarity|rename)/.test(lines[i]!) || lines[i] === "") { i++; continue }
      return false
    }
    const want = [Number(m[1] ?? 1), Number(m[2] ?? 1)]
    let o = 0, n = 0
    i++
    while (i < lines.length && (o < want[0]! || n < want[1]!)) {
      const c = lines[i]![0]
      if (c === "-") o++
      else if (c === "+") n++
      else if (c === " " || lines[i] === "") (o++, n++)
      else if (c === "\\") {}
      else return false
      i++
    }
    if (o !== want[0] || n !== want[1]) return false
  }
  return true
}

/** Pi's diff format ("   3 ctx", "+  4 added", "-  4 removed", "  ..." gaps; old-file numbers) → unified diff. */
export function unifiedFromPiDiff(d: string, path = "file"): string | null {
  if (/^(---|@@)/m.test(d)) return d // already unified
  const hunks: { lines: string[]; oldStart: number }[] = []
  let cur: { lines: string[]; oldStart: number } | null = null
  for (const raw of d.split("\n")) {
    const m = raw.match(/^([ +-])\s*(\d+) (.*)$/) ?? raw.match(/^([ +-])\s*(\d+)$/)
    if (!m) {
      if (/^\s*\.\.\.\s*$/.test(raw)) cur = null
      continue
    }
    if (!cur) hunks.push((cur = { lines: [], oldStart: Number(m[2]) }))
    cur.lines.push(m[1] + (m[3] ?? ""))
  }
  if (!hunks.length) return null
  let out = `--- a/${path}\n+++ b/${path}\n`
  let delta = 0
  for (const h of hunks) {
    const oldN = h.lines.filter((l) => l[0] !== "+").length, newN = h.lines.filter((l) => l[0] !== "-").length
    out += `@@ -${h.oldStart},${oldN} +${h.oldStart + delta},${newN} @@\n${h.lines.join("\n")}\n`
    delta += newN - oldN
  }
  return out
}

// ------------------------------------------------------------------ tool input / output

/** Strip `cat -n` style prefixes ("   12→", "12\t") from file-read output; returns the first line number. */
function stripLineNumbers(out: string): { text: string; offset: number } | null {
  const lines = out.split("\n")
  const re = /^\s*(\d+)(?:→|\t)(.*)$/
  const sample = lines.slice(0, 20).filter((l) => l.trim())
  if (!sample.length || sample.filter((l) => re.test(l)).length < sample.length * 0.8) return null
  const first = Number(lines.find((l) => re.test(l))?.match(re)?.[1] ?? 1)
  return { text: lines.map((l) => l.match(re)?.[2] ?? l).join("\n").replace(/\n+$/, ""), offset: first - 1 }
}

function todoItems(inp: any): { text: string; status: string }[] | null {
  const arr = inp?.todos ?? inp?.plan ?? inp?.items ?? inp?.merge
  if (!Array.isArray(arr) || !arr.length) return null
  return arr.map((t: any) => ({ text: String(t.content ?? t.step ?? t.text ?? t.title ?? t.description ?? JSON.stringify(t)), status: String(t.status ?? (t.completed ? "completed" : "pending")) }))
}

/** Blocks describing a tool's input. */
export function toolInputBlocks(sp: Span, L: Limits): Block[] {
  const name: string = sp.attrs.tool ?? "tool"
  const inp = parseInput(sp.attrs.input)
  const cat = toolCategory(name)
  const out: Block[] = []
  if (typeof inp === "string") {
    if (/apply_patch/.test(name) || inp.startsWith("*** Begin Patch")) return patchBlocks(inp, L)
    return code(inp, L, /exec/.test(name) ? { ft: "javascript" } : { lang: sniffLang(inp), wrap: true })
  }
  if (!inp || typeof inp !== "object") return [{ k: "text", text: String(inp ?? "") }]

  // shell
  const cmd = inp.command ?? inp.cmd ?? inp.CommandLine ?? inp.script
  if (cmd != null && (cat === "shell" || typeof cmd === "string" || Array.isArray(cmd))) {
    const c = Array.isArray(cmd) ? (cmd.length === 3 && /sh$/.test(cmd[0]) ? cmd[2] : cmd.join(" ")) : String(cmd)
    if (str(inp.description)) out.push({ k: "text", text: inp.description, fg: "muted", italic: true })
    for (const seg of splitHeredocs(c)) {
      if (seg.kind === "cmd") out.push(...code(seg.text, L, { lang: "bash", wrap: true, label: "$" }))
      else {
        out.push({ k: "role", role: "heredoc", name: seg.label })
        const syn = seg.path ? syntaxFor(seg.path) : { lang: seg.lang }
        out.push(...code(seg.text, L, { ...syn, numbers: true }))
      }
    }
    const rest = Object.entries(inp).filter(([k, v]) => !["command", "cmd", "CommandLine", "script", "description"].includes(k) && v != null && v !== "")
    if (rest.length) out.push({ k: "kv", rows: rest.map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]) })
    return out
  }
  const path = pick(inp, ["file_path", "filePath", "path", "target_file", "TargetFile", "AbsolutePath", "notebook_path", "file"])
  // edits
  if (sp.attrs.patch?.length && path) return [{ k: "kv", rows: [["file", tildify(path)]] }, { k: "diff", diff: unifiedFromHunks(sp.attrs.patch, path), ft: filetypeOf(path), numbers: true }]
  const recorded = typeof sp.attrs.unifiedDiff === "string" ? unifiedFromPiDiff(sp.attrs.unifiedDiff, path) : null
  if (recorded) return [...(path ? [{ k: "kv", rows: [["file", tildify(path)]] } as Block] : []), { k: "diff", diff: recorded, ft: filetypeOf(path), numbers: true }]
  const oldS = pick(inp, ["old_string", "oldString", "old_str", "oldText", "old"]) ?? (typeof inp.old_string === "string" ? "" : undefined)
  const newS = pick(inp, ["new_string", "newString", "new_str", "newText", "new"])
  if (newS != null && (oldS != null || "old_string" in inp || "oldString" in inp)) {
    return [{ k: "kv", rows: [["file", tildify(path ?? "")], ...(inp.replace_all ? [["replace all", "yes"]] as [string, string][] : [])] }, { k: "diff", diff: unifiedFromStrings(oldS ?? "", newS, path), ft: filetypeOf(path), numbers: false }]
  }
  if (Array.isArray(inp.edits) && inp.edits.length) {
    out.push({ k: "kv", rows: [["file", tildify(path ?? "")], ["edits", String(inp.edits.length)]] })
    for (const e of inp.edits.slice(0, 20)) out.push({ k: "diff", diff: unifiedFromStrings(pick(e, ["old_string", "oldText", "old"]) ?? "", pick(e, ["new_string", "newText", "new"]) ?? "", path), ft: filetypeOf(path), numbers: false })
    return out
  }
  if (typeof inp.input === "string" && inp.input.includes("*** Begin Patch")) return patchBlocks(inp.input, L)
  if (typeof inp.patch === "string") return patchBlocks(inp.patch, L)
  // writes
  const content = pick(inp, ["content", "contents", "file_text", "text", "CodeContent"])
  if (path && content != null && (cat === "edit" || cat === "other")) {
    return [{ k: "kv", rows: [["file", tildify(path)], ["size", `${content.split("\n").length} lines`]] }, ...code(content, L, { ...syntaxFor(path), numbers: true })]
  }
  // todo / plan
  const todos = todoItems(inp)
  if (todos) return [{ k: "todo", items: todos }]
  // subagent
  if (cat === "agent" && str(inp.prompt ?? inp.task ?? inp.message)) {
    const rest = Object.entries(inp).filter(([k, v]) => !["prompt", "task", "message"].includes(k) && v != null && typeof v !== "object")
    if (rest.length) out.push({ k: "kv", rows: rest.map(([k, v]) => [k, String(v)]) })
    out.push(...prose(String(inp.prompt ?? inp.task ?? inp.message), L))
    return out
  }
  // generic: scalars as key/value, long or multi-line strings as code, objects as JSON
  const rows: [string, string][] = []
  const tail: Block[] = []
  for (const [k, v] of Object.entries(inp)) {
    if (v == null || v === "") continue
    if (typeof v === "string" && (v.includes("\n") || v.length > 160)) {
      const lang = /sql|query/i.test(k) ? "sql" : /script|code|command|cmd/i.test(k) ? "bash" : sniffLang(v)
      tail.push({ k: "role", role: k }, ...code(v, L, path ? { ...syntaxFor(path), wrap: true } : { lang, wrap: true }))
    }
    else if (typeof v === "object") tail.push({ k: "role", role: k }, ...code(JSON.stringify(v, null, 2), L, { ft: "javascript" }))
    else rows.push([k, k.toLowerCase().includes("path") ? tildify(String(v)) : String(v)])
  }
  return [...(rows.length ? [{ k: "kv", rows } as Block] : []), ...tail]
}

function patchBlocks(patch: string, L: Limits): Block[] {
  const files = unifiedFromApplyPatch(patch)
  if (!files.length) return code(patch, L)
  const out: Block[] = []
  for (const f of files.slice(0, 30)) {
    out.push({ k: "role", role: f.kind === "Add" ? "added" : f.kind === "Delete" ? "deleted" : "modified", name: tildify(f.path) })
    if (f.diff.includes("\n@@ ")) out.push({ k: "diff", diff: f.diff, ft: filetypeOf(f.path), numbers: false })
    else out.push({ k: "text", text: f.kind === "Delete" ? "(file deleted)" : "(no line changes: rename or empty update)", fg: "muted", italic: true })
  }
  return out
}

/** Blocks describing a tool's output. */
export function toolOutputBlocks(sp: Span, L: Limits): Block[] {
  const out: Block[] = []
  const text = String(sp.attrs.output ?? (sp.open ? "(still running)" : ""))
  const inp = parseInput(sp.attrs.input)
  const path = inp && typeof inp === "object" ? pick(inp, ["file_path", "filePath", "path", "target_file", "AbsolutePath"]) : undefined
  const cat = toolCategory(sp.attrs.tool ?? "")
  for (const img of sp.attrs.images ?? []) out.push({ k: "image", img })
  if (out.length && /^(\s*\[image\]\s*)+$/.test(text)) return out // the placeholder text is just the image
  if (!text.trim()) return out.length ? out : [{ k: "text", text: "(no output)", fg: "muted", italic: true }]
  if (sp.error) return [...out, ...code(text, L, { tone: "error", wrap: true })]
  if (cat === "read") {
    const stripped = stripLineNumbers(text)
    if (stripped) return [...out, ...code(stripped.text, L, { ...syntaxFor(path), numbers: true, offset: stripped.offset })]
    return [...out, ...code(text, L, syntaxFor(path))]
  }
  if (cat === "web" || cat === "agent") return [...out, ...prose(text, L)]
  const sniff = sniffLang(text)
  if (sniff === "json") {
    try {
      return [...out, ...code(JSON.stringify(JSON.parse(text.trim()), null, 2), L, { lang: "json" })]
    } catch {}
  }
  if (sniff === "diff") return [...out, ...(validDiff(text) ? [{ k: "diff", diff: text, numbers: true } as Block] : code(text, L, { lang: "diff" }))]
  return [...out, ...code(text, L, { lang: sniff })]
}

// ------------------------------------------------------------------ observation cards

function callSummary(c: Span): { name: string; summary: string; error?: boolean; id?: string } {
  const label = toolLabel(c.attrs.tool ?? "tool", c.attrs.input)
  const i = label.indexOf(" · ")
  return { name: c.attrs.tool ?? "tool", summary: i >= 0 ? label.slice(i + 3) : "", error: c.error, id: c.id }
}

function generationCards(sp: Span, L: Limits): Card[] {
  const parent = sp.parent
  const sibs = parent?.children ?? []
  const idx = sibs.indexOf(sp)
  const input: Block[] = []
  const prior: Span[] = []
  for (let j = idx - 1; j >= 0; j--) {
    const c = sibs[j]!
    if (c.kind === "llm") break
    prior.unshift(c)
  }
  if (!sibs.slice(0, idx).some((c) => c.kind === "llm") && parent?.attrs.prompt) {
    input.push({ k: "role", role: "user" }, ...prose(dropImageMarkers(parent.attrs.prompt, parent.attrs.images), L))
    for (const img of imagesFor(parent.attrs.prompt, parent.attrs.images)) input.push({ k: "image", img })
  }
  for (const c of prior) {
    if (c.kind === "tool") {
      const s = callSummary(c)
      input.push({ k: "role", role: "tool", name: `${s.name}${s.summary ? " · " + s.summary : ""}`, error: c.error })
      const o = String(c.attrs.output ?? (c.open ? "(still running)" : ""))
      input.push(...code(o || "(no output)", { ...L, code: Math.min(L.code, 12) }, { tone: c.error ? "error" : undefined, lang: sniffLang(o) }))
      for (const img of c.attrs.images ?? []) input.push({ k: "image", img })
    } else if (c.kind === "event") {
      input.push({ k: "role", role: c.name.split(" · ")[0] ?? "message" }, ...prose(dropImageMarkers(c.attrs.text ?? "", c.attrs.images), { ...L, text: 1500 }, true))
      for (const img of imagesFor(c.attrs.text, c.attrs.images)) input.push({ k: "image", img })
    }
  }
  const output: Block[] = []
  const th = (sp.attrs.thinking ?? []).filter(Boolean).join("\n\n")
  if (th) output.push({ k: "role", role: "reasoning" }, { k: "text", text: th.length > L.text ? th.slice(0, L.text) + "…" : th, fg: "muted", italic: true })
  const tx = (sp.attrs.text ?? []).filter(Boolean).join("\n\n")
  if (tx) output.push({ k: "role", role: "assistant" }, ...prose(tx, L))
  const calls = sibs.filter((c) => c.kind === "tool" && c.attrs.llm === sp.id).map(callSummary)
  const server = sp.children.filter((c) => c.kind === "server").map((c) => ({ ...callSummary(c), name: `${c.attrs.tool} (server)` }))
  if (calls.length || server.length) output.push({ k: "role", role: "tool calls" }, { k: "calls", items: [...calls, ...server] })
  if (sp.attrs.error) output.push({ k: "role", role: "error", error: true }, { k: "code", text: String(sp.attrs.error), tone: "error", wrap: true })

  const u: Usage | undefined = sp.attrs.usage
  const rows: [string, string, string?][] = []
  const add = (k: string, v: any, c?: string) => v != null && v !== "" && v !== 0 && rows.push([k, typeof v === "number" ? v.toLocaleString() : String(v), c])
  add("model", sp.attrs.model, "llm")
  add("input tokens", u?.input); add("cache read", u?.cacheRead); add("cache write", u?.cacheWrite)
  add("output tokens", u?.output); add("reasoning tokens", u?.reasoning)
  add("stop reason", sp.attrs.stopReason)
  add("thinking time", sp.attrs.thinkingMs ? fmtDur(sp.attrs.thinkingMs / 1000) : undefined)
  add("timing", sp.attrs.timing === "exact" ? "exact (request start recorded)" : "inferred from the previous event")
  for (const k of ["effort", "querySource", "advisor", "requestId", "agentName", "cost"]) add(k, sp.attrs[k])
  return [
    { title: "Input", blocks: input.length ? input : [{ k: "text", text: "(no recorded input)", fg: "muted", italic: true }] },
    { title: "Output", blocks: output.length ? output : [{ k: "text", text: "(no recorded output)", fg: "muted", italic: true }] },
    { title: "Metadata", blocks: [{ k: "kv", rows }] },
  ]
}

function finalText(sp: Span): string | undefined {
  const llms = [...sp.walk()].filter((x) => x.kind === "llm" && x.turn() === sp.turn())
  for (let i = llms.length - 1; i >= 0; i--) {
    const t = (llms[i]!.attrs.text ?? []).filter(Boolean).join("\n\n")
    if (t) return t
  }
  return undefined
}

export function observationCards(sp: Span, now: number | null, full = false): Card[] {
  const L = full ? FULL : PREVIEW
  if (sp.kind === "llm") return generationCards(sp, L)
  if (sp.kind === "tool" || sp.kind === "server") {
    const meta: [string, string, string?][] = []
    const out = String(sp.attrs.output ?? "")
    for (const [k, v] of Object.entries(sp.attrs.resultMeta ?? {})) {
      if (v === "" || v == null || v === false || meta.length >= 12) continue
      if (/^(prompt|oldString|newString|old_string|new_string|content|originalFile|structuredPatch|filePath|file_path)$/.test(k)) continue
      const sv = String(v)
      if (sv.length > 200 || sv.includes("\n") || (out && out.includes(sv) && sv.length > 20)) continue // already shown above
      meta.push([k, sv])
    }
    if (typeof sp.attrs.error === "string") meta.push(["error", sp.attrs.error, "error"])
    meta.push(["call id", sp.id.length < 80 ? sp.id : sp.id.slice(0, 77) + "…"])
    meta.push(["duration", `${fmtDur(sp.duration)}  (wall time, includes approval waits)`])
    return [
      { title: `Input · ${sp.attrs.tool ?? "tool"}`, blocks: toolInputBlocks(sp, L) },
      { title: sp.error ? "Output · error" : "Output", tone: sp.error ? "error" : undefined, blocks: toolOutputBlocks(sp, L) },
      { title: "Metadata", blocks: [{ k: "kv", rows: meta }] },
    ]
  }
  if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const cards: Card[] = []
    if (sp.attrs.prompt) {
      const b: Block[] = [{ k: "role", role: "user" }, ...prose(dropImageMarkers(sp.attrs.prompt, sp.attrs.images), L)]
      for (const img of imagesFor(sp.attrs.prompt, sp.attrs.images)) b.push({ k: "image", img })
      cards.push({ title: "Input", blocks: b })
    }
    if (sp.kind !== "session") {
      const ft = finalText(sp)
      if (ft) cards.push({ title: "Output", blocks: [{ k: "role", role: "assistant" }, ...prose(ft, L)] })
    }
    const g = aggregate(sp)
    const m = sp.attrs.agentMeta ?? {}
    const rows: [string, string, string?][] = []
    const add = (k: string, v: any, c?: string) => v != null && v !== "" && rows.push([k, String(v), c])
    add("agent type", m.agentType ?? sp.attrs.agentType, "agent"); add("description", m.description); add("agent id", sp.attrs.agentId)
    if (sp.attrs.fork) add("fork", "yes (inherits the parent's context)")
    add("origin", sp.attrs.origin)
    if (sp.attrs.reportedDurationMs != null) add("reported", `${fmtDur(sp.attrs.reportedDurationMs / 1000)}  (agent's own timer)`)
    if (sp.attrs.interrupted) add("interrupted", "yes", "warn")
    add("generations", `${g.llm}   Σ ${fmtDur(g.llmTime)}`); add("tool calls", `${g.tool}   Σ ${fmtDur(g.toolTime)}`)
    add("tokens", `${humanTokens(g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite)} in → ${humanTokens(g.tokens.output)} out`)
    add("models", [...g.models].map(([k, n]) => `${k} ×${n}`).join(", "))
    cards.push({ title: "Metadata", blocks: [{ k: "kv", rows }] })
    if (g.byTool.size) {
      const top = [...g.byTool].sort((a, b) => b[1].total - a[1].total).slice(0, 12)
      cards.push({ title: "Tools", blocks: [{ k: "kv", rows: top.map(([n, t]) => [n, `×${t.n}   ${fmtDur(t.total)}${t.err ? `   ${t.err} failed` : ""}`, t.err ? "error" : undefined]) }] })
    }
    return cards
  }
  if (sp.kind === "hook") {
    const h = sp.attrs.hook
    const b: Block[] = []
    if (h?.command) b.push({ k: "role", role: "command" }, ...code(h.command, L, { wrap: true, lang: "bash" }))
    for (const k of ["stdout", "stderr", "content"]) if (h?.[k] && String(h[k]).trim() && String(h[k]).trim() !== "{}") b.push({ k: "role", role: k }, ...code(String(h[k]), L, { wrap: true }))
    for (const i of sp.attrs.hooks ?? []) b.push({ k: "role", role: fmtDur((i.durationMs ?? 0) / 1000) }, ...code(String(i.command ?? ""), L, { wrap: true, lang: "bash" }))
    return [{ title: "Hook", blocks: b }, { title: "Metadata", blocks: [{ k: "kv", rows: [["event", String(h?.hookEvent ?? "")], ["exit code", String(h?.exitCode ?? "")]] }] }]
  }
  const b: Block[] = prose(dropImageMarkers(sp.attrs.text ?? "", sp.attrs.images), L)
  for (const img of imagesFor(sp.attrs.text, sp.attrs.images)) b.push({ k: "image", img })
  return [{ title: "Content", blocks: b }]
}

/** JSON view of an observation (never includes image bytes). */
export function observationJson(sp: Span, now: number | null, full: boolean): string {
  const clipStr = (v: any): any => {
    if (typeof v === "string") return full || v.length <= 600 ? v : v.slice(0, 600) + `… (${v.length.toLocaleString()} chars)`
    if (Array.isArray(v)) return v.map(clipStr)
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipStr(x)]))
    return v
  }
  const { images, ...attrs } = sp.attrs
  const end = sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? sp.subtreeEnd() : sp.end
  return JSON.stringify({
    id: sp.id, type: sp.kind, name: sp.name,
    startTime: sp.start != null ? new Date(sp.start * 1000).toISOString() : null,
    endTime: end != null ? new Date(end * 1000).toISOString() : null,
    latency: spanDuration(sp, now), level: sp.error ? "ERROR" : sp.open ? "RUNNING" : "DEFAULT",
    children: sp.children.length,
    attributes: clipStr(attrs),
    ...(images?.length ? { images: images.map((i: ImageRef) => ({ mime: i.mime, bytes: Math.floor((i.b64.length * 3) / 4) })) } : {}),
  }, null, 2)
}
