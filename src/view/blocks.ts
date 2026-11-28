/**
 * Content builders: a span's input, output, prompt and messages as spec blocks. Tool formatting keys on
 * the tool's category and the shape of its input, not on one agent's tool names. Runs where the
 * transcripts are (Node): it may read image files referenced by path.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { tildify, toolCategory, toolLabel, type ImageRef } from "../core/format"
import { langForPath, sniffLang, splitHeredocs } from "../core/lang"
import type { Span } from "../core/span"
import { unifiedFromApplyPatch, unifiedFromHunks, unifiedFromPiDiff, unifiedFromStrings, validDiff } from "./diffs"
import type { Block, Tone } from "./spec"

export interface Limits {
  code: number // max lines per code/diff block
  text: number // max chars of prose
}
export const PREVIEW: Limits = { code: 160, text: 6000 }
export const FULL: Limits = { code: 20000, text: 2_000_000 }

/** Collects image bytes while blocks reference them by key: `${span id}#${n}` in block order. */
export class Assets {
  readonly map = new Map<string, ImageRef>()
  private n = 0
  constructor(private readonly prefix: string) {}
  add(img: ImageRef): Block {
    const asset = `${this.prefix}#${this.n++}`
    this.map.set(asset, img)
    return { k: "image", asset, mime: img.mime, bytes: Math.floor((img.b64.length * 3) / 4) }
  }
}

export interface Ctx {
  L: Limits
  assets: Assets
}

const EXPAND = { do: "expand" } as const

function capLines(s: string, n: number): { text: string; more: number } {
  const lines = s.split("\n")
  return lines.length <= n ? { text: s, more: 0 } : { text: lines.slice(0, n).join("\n"), more: lines.length - n }
}

/** Language for a file path (common ids: typescript, python, bash …). */
function syntaxFor(path: string | undefined): { lang?: string; path?: string } {
  if (!path) return {}
  const lang = langForPath(path)
  return lang ? { lang, path } : { path }
}

/** Specs are plain JSON: leave out fields that are undefined instead of carrying them. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T
}

export function code(text: string, L: Limits, o: Omit<Extract<Block, { k: "code" }>, "k" | "text"> = {}): Block[] {
  const { text: t, more } = capLines(text.replace(/\t/g, "  "), L.code)
  const out: Block[] = [defined({ k: "code" as const, text: t, ...o })]
  if (more) out.push({ k: "more", hidden: more, unit: "lines", action: EXPAND })
  return out
}

export function prose(text: string, L: Limits, o: { tone?: Tone; italic?: boolean } = {}): Block[] {
  const t = text.length > L.text ? text.slice(0, L.text) : text
  const out: Block[] = [{ k: "markdown", text: t, ...o }]
  if (text.length > L.text) out.push({ k: "more", hidden: text.length - L.text, unit: "characters", action: EXPAND })
  return out
}

// ------------------------------------------------------------------ prompts

const INJECTED = "system-reminder|local-command-caveat|local-command-stdout|environment_context|user_instructions|codex_internal_context|permissions instructions"
const PROMPT_PART = new RegExp(`<(pasted_content|${INJECTED})\\b[^>]*>([\\s\\S]*?)(?:<\\/\\1\\b[^>]*>|$)`, "g")

/**
 * A prompt as the person wrote it: a slash command as a command; pasted text and context the agent
 * added folded away. Parts are cut separately, so the person's own words survive a long paste.
 */
export function promptBlocks(text: string, cx: Ctx, images?: ImageRef[]): Block[] {
  const out: Block[] = []
  const name = text.match(/<command-name>([\s\S]*?)<\/command-name>/)
  if (name) out.push({ k: "command", name: name[1]!.trim(), args: text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? "" })
  else {
    let last = 0
    const words = (s: string) => {
      const t = dropImageMarkers(s, images).trim()
      if (t) out.push(...prose(t, cx.L))
    }
    for (const m of text.matchAll(PROMPT_PART)) {
      words(text.slice(last, m.index))
      const inner = m[2]!.trim()
      const lines = inner.split("\n").length
      if (m[1] === "pasted_content") out.push({ k: "fold", title: `Pasted text, ${lines} ${lines === 1 ? "line" : "lines"}`, open: false, blocks: prose(inner, cx.L) })
      else out.push({ k: "fold", title: `Added by the agent (${m[1]!.replace(/[_-]/g, " ")})`, open: false, tone: "muted", blocks: code(inner, cx.L, { wrap: true }) })
      last = m.index! + m[0].length
    }
    words(text.slice(last))
  }
  for (const img of imagesFor(text, images)) out.push(cx.assets.add(img))
  return out.length ? out : [{ k: "text", text: "(empty)", tone: "muted", italic: true }]
}

// ------------------------------------------------------------------ images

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
export function dropImageMarkers(text: string, images: unknown[] | undefined): string {
  return images?.length ? text.replace(/^\s*\[image\]\s*$/gm, "").replace(/\n{3,}/g, "\n\n").trim() : text
}

/** Message text with its images. */
export function messageBlocks(text: string, images: ImageRef[] | undefined, cx: Ctx, o: { tone?: Tone; L?: Limits } = {}): Block[] {
  const out: Block[] = []
  const t = dropImageMarkers(text, images)
  if (t.trim()) out.push(...prose(t, o.L ?? cx.L, o.tone ? { tone: o.tone } : {}))
  for (const img of imagesFor(text, images)) out.push(cx.assets.add(img))
  return out
}

// ------------------------------------------------------------------ tool input / output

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
export function pick(o: any, keys: string[]): string | undefined {
  for (const k of keys) if (str(o?.[k])) return o[k]
  return undefined
}

/** Strip `cat -n` style prefixes ("   12→", "12\t") from file-read output; returns the first line number. */
function stripLineNumbers(out: string): { text: string; first: number } | null {
  const lines = out.split("\n")
  const re = /^\s*(\d+)(?:→|\t)(.*)$/
  const sample = lines.slice(0, 20).filter((l) => l.trim())
  if (!sample.length || sample.filter((l) => re.test(l)).length < sample.length * 0.8) return null
  const first = Number(lines.find((l) => re.test(l))?.match(re)?.[1] ?? 1)
  return { text: lines.map((l) => l.match(re)?.[2] ?? l).join("\n").replace(/\n+$/, ""), first }
}

function todoItems(inp: any): { text: string; state: "done" | "doing" | "todo" }[] | null {
  const arr = inp?.todos ?? inp?.plan ?? inp?.items ?? inp?.merge
  if (!Array.isArray(arr) || !arr.length) return null
  return arr.map((t: any) => {
    const status = String(t.status ?? (t.completed ? "completed" : "pending"))
    return {
      text: String(t.content ?? t.step ?? t.text ?? t.title ?? t.description ?? JSON.stringify(t)),
      state: /complete|done/i.test(status) ? "done" : /progress|active/i.test(status) ? "doing" : "todo",
    }
  })
}

const fileFact = (path: string | undefined, extra: [string, string][] = []): Block => ({
  k: "facts",
  rows: [...(path ? [{ label: "File", value: tildify(path) }] : []), ...extra.map(([label, value]) => ({ label, value }))],
})

/** Blocks describing a tool's input. */
export function toolInputBlocks(sp: Span, cx: Ctx): Block[] {
  const L = cx.L
  const name: string = sp.attrs.tool ?? "tool"
  const inp = parseInput(sp.attrs.input)
  const cat = toolCategory(name)
  const out: Block[] = []
  if (typeof inp === "string") {
    if (/apply_patch/i.test(name) || inp.startsWith("*** Begin Patch")) return patchBlocks(inp, L)
    return code(inp, L, /exec/.test(name) ? { lang: "javascript" } : { lang: sniffLang(inp), wrap: true })
  }
  if (!inp || typeof inp !== "object") return [{ k: "text", text: String(inp ?? "") }]

  // shell
  const cmd = inp.command ?? inp.cmd ?? inp.CommandLine ?? inp.script
  if (cmd != null && (cat === "shell" || typeof cmd === "string" || Array.isArray(cmd))) {
    const c = Array.isArray(cmd) ? (cmd.length === 3 && /sh$/.test(cmd[0]) ? cmd[2] : cmd.join(" ")) : String(cmd)
    if (str(inp.description)) out.push({ k: "text", text: inp.description, tone: "muted", italic: true })
    for (const seg of splitHeredocs(c)) {
      if (seg.kind === "cmd") out.push(...code(seg.text, L, { lang: "bash", wrap: true, prompt: "$" }))
      else {
        out.push(defined({ k: "heading" as const, text: "Heredoc", detail: seg.label || undefined }))
        out.push(...code(seg.text, L, { ...(seg.path ? syntaxFor(seg.path) : seg.lang ? { lang: seg.lang } : {}), lineNumbers: true }))
      }
    }
    const rest = Object.entries(inp).filter(([k, v]) => !["command", "cmd", "CommandLine", "script", "description"].includes(k) && v != null && v !== "")
    if (rest.length) out.push({ k: "facts", rows: rest.map(([k, v]) => ({ label: k, value: typeof v === "string" ? v : JSON.stringify(v) })) })
    return out
  }
  const path = pick(inp, ["file_path", "filePath", "path", "target_file", "TargetFile", "AbsolutePath", "notebook_path", "file"])
  // edits
  if (sp.attrs.patch?.length && path) return [fileFact(path), { k: "diff", patch: unifiedFromHunks(sp.attrs.patch, path), ...syntaxFor(path), lineNumbers: true }]
  const recorded = typeof sp.attrs.unifiedDiff === "string" ? unifiedFromPiDiff(sp.attrs.unifiedDiff, path) : null
  if (recorded) return [...(path ? [fileFact(path)] : []), { k: "diff", patch: recorded, ...syntaxFor(path), lineNumbers: true }]
  const oldS = pick(inp, ["old_string", "oldString", "old_str", "oldText", "old"]) ?? (typeof inp.old_string === "string" ? "" : undefined)
  const newS = pick(inp, ["new_string", "newString", "new_str", "newText", "new"])
  if (newS != null && (oldS != null || "old_string" in inp || "oldString" in inp)) {
    return [fileFact(path, inp.replace_all ? [["Replace all", "yes"]] : []), { k: "diff", patch: unifiedFromStrings(oldS ?? "", newS, path), ...syntaxFor(path), lineNumbers: false }]
  }
  if (Array.isArray(inp.edits) && inp.edits.length) {
    out.push(fileFact(path, [["Edits", String(inp.edits.length)]]))
    for (const e of inp.edits.slice(0, 20)) out.push({ k: "diff", patch: unifiedFromStrings(pick(e, ["old_string", "oldText", "old"]) ?? "", pick(e, ["new_string", "newText", "new"]) ?? "", path), ...syntaxFor(path), lineNumbers: false })
    return out
  }
  if (typeof inp.input === "string" && inp.input.includes("*** Begin Patch")) return patchBlocks(inp.input, L)
  if (typeof inp.patch === "string") return patchBlocks(inp.patch, L)
  // writes
  const content = pick(inp, ["content", "contents", "file_text", "text", "CodeContent"])
  if (path && content != null && (cat === "edit" || cat === "other")) {
    return [fileFact(path, [["Size", `${content.split("\n").length} lines`]]), ...code(content, L, { ...syntaxFor(path), lineNumbers: true })]
  }
  // todo / plan
  const todos = todoItems(inp)
  if (todos) return [{ k: "todo", items: todos }]
  // subagent
  if (cat === "agent" && str(inp.prompt ?? inp.task ?? inp.message)) {
    const rest = Object.entries(inp).filter(([k, v]) => !["prompt", "task", "message"].includes(k) && v != null && typeof v !== "object")
    if (rest.length) out.push({ k: "facts", rows: rest.map(([k, v]) => ({ label: k, value: String(v) })) })
    out.push(...prose(String(inp.prompt ?? inp.task ?? inp.message), L))
    return out
  }
  // generic: scalars as facts, long or multi-line strings as code, objects as JSON
  const rows: { label: string; value: string }[] = []
  const tail: Block[] = []
  for (const [k, v] of Object.entries(inp)) {
    if (v == null || v === "") continue
    if (typeof v === "string" && (v.includes("\n") || v.length > 160)) {
      const lang = /sql|query/i.test(k) ? "sql" : /script|code|command|cmd/i.test(k) ? "bash" : sniffLang(v)
      tail.push({ k: "heading", text: k }, ...code(v, L, path ? { ...syntaxFor(path), wrap: true } : { lang, wrap: true }))
    } else if (typeof v === "object") tail.push({ k: "heading", text: k }, ...code(JSON.stringify(v, null, 2), L, { lang: "json" }))
    else rows.push({ label: k, value: k.toLowerCase().includes("path") ? tildify(String(v)) : String(v) })
  }
  return [...(rows.length ? [{ k: "facts", rows } as Block] : []), ...tail]
}

function patchBlocks(patch: string, L: Limits): Block[] {
  const files = unifiedFromApplyPatch(patch)
  if (!files.length) return code(patch, L)
  const out: Block[] = []
  for (const f of files.slice(0, 30)) {
    const verb = f.kind === "Add" ? "Added" : f.kind === "Delete" ? "Deleted" : "Modified"
    out.push(defined({ k: "heading" as const, text: verb, detail: tildify(f.path), tone: f.kind === "Add" ? ("good" as const) : f.kind === "Delete" ? ("bad" as const) : undefined }))
    if (f.diff.includes("\n@@ ")) out.push({ k: "diff", patch: f.diff, ...syntaxFor(f.path), lineNumbers: false })
    else out.push({ k: "text", text: f.kind === "Delete" ? "(file deleted)" : "(no line changes: rename or empty update)", tone: "muted", italic: true })
  }
  return out
}

/** Blocks describing a tool's output. */
export function toolOutputBlocks(sp: Span, cx: Ctx): Block[] {
  const L = cx.L
  const out: Block[] = []
  const text = String(sp.attrs.output ?? (sp.open ? "(still running)" : ""))
  const inp = parseInput(sp.attrs.input)
  const path = inp && typeof inp === "object" ? pick(inp, ["file_path", "filePath", "path", "target_file", "AbsolutePath"]) : undefined
  const cat = toolCategory(sp.attrs.tool ?? "")
  for (const img of sp.attrs.images ?? []) out.push(cx.assets.add(img))
  if (out.length && /^(\s*\[image\]\s*)+$/.test(text)) return out // the placeholder text is just the image
  if (!text.trim()) return out.length ? out : [{ k: "text", text: "(no output)", tone: "muted", italic: true }]
  if (sp.error) return [...out, ...code(text, L, { tone: "bad", wrap: true })]
  if (cat === "read") {
    const stripped = stripLineNumbers(text)
    if (stripped) return [...out, ...code(stripped.text, L, { ...syntaxFor(path), lineNumbers: true, firstLine: stripped.first })]
    return [...out, ...code(text, L, syntaxFor(path))]
  }
  if (cat === "web" || cat === "agent") return [...out, ...prose(text, L)]
  const sniff = sniffLang(text)
  if (sniff === "json") {
    try {
      return [...out, ...code(JSON.stringify(JSON.parse(text.trim()), null, 2), L, { lang: "json" })]
    } catch {}
  }
  if (sniff === "diff") return [...out, ...(validDiff(text) ? [{ k: "diff", patch: text, lineNumbers: true } as Block] : code(text, L, { lang: "diff" }))]
  return [...out, ...code(text, L, sniff ? { lang: sniff } : {})]
}

/** One tool call as a line: its name and argument. */
export function callSummary(c: Span): { name: string; summary: string } {
  const label = toolLabel(c.attrs.tool ?? "tool", c.attrs.input)
  const i = label.indexOf(" · ")
  return { name: c.attrs.tool ?? "tool", summary: i >= 0 ? label.slice(i + 3) : "" }
}
