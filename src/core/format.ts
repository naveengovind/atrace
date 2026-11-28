import { homedir } from "node:os"

export const HOME = homedir()

export function fmtDur(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return "…"
  if (sec < 0) sec = 0
  if (sec < 1) return `${Math.round(sec * 1000)}ms`
  if (sec < 60) return `${sec.toFixed(1)}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m${String(Math.floor(sec % 60)).padStart(2, "0")}s`
  return `${Math.floor(sec / 3600)}h${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}m`
}

export function humanTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

export function oneLine(s: string, n = 80): string {
  s = (s ?? "").replace(/\s+/g, " ").trim()
  return s.length <= n ? s : s.slice(0, n - 1) + "…"
}

export function tildify(p: string | null | undefined): string {
  if (!p) return ""
  return p.startsWith(HOME) ? "~" + p.slice(HOME.length) : p
}

export const MAX_TEXT = 100_000
export function clip(s: string, n = MAX_TEXT): string {
  return s.length <= n ? s : s.slice(0, n) + `\n… [${(s.length - n).toLocaleString()} more chars]`
}

export function parseTs(v: unknown): number | null {
  if (v == null || v === "") return null
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return null
    if (v > 1e17) return v / 1e9 // ns
    if (v > 1e14) return v / 1e6 // µs
    if (v > 1e11) return v / 1e3 // ms
    return v // s
  }
  if (typeof v === "string") {
    if (/^\d+(\.\d+)?$/.test(v)) return parseTs(Number(v))
    // SQLite "YYYY-MM-DD HH:MM:SS" (UTC) has no zone marker
    const iso = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.test(v) && !/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v.replace(" ", "T") + "Z" : v
    const t = Date.parse(iso)
    return Number.isFinite(t) ? t / 1000 : null
  }
  return null
}

/** Flatten assorted message / tool-result content shapes into text. */
export function contentText(c: any): string {
  if (c == null) return ""
  if (typeof c === "string") return c
  if (typeof c === "number" || typeof c === "boolean") return String(c)
  if (!Array.isArray(c)) c = [c]
  const parts: string[] = []
  for (const b of c) {
    if (b == null) continue
    if (typeof b === "string") parts.push(b)
    else if (typeof b === "object") {
      const t = b.type
      if (t === "text" || t === "input_text" || t === "output_text") parts.push(b.text ?? "")
      else if (t === "image" || t === "input_image" || t === "image_url") parts.push("[image]")
      else if (b.encrypted_content || (typeof t === "string" && t.endsWith("redacted_result"))) parts.push("[redacted]")
      else if ("content" in b) parts.push(contentText(b.content))
      else if ("text" in b) parts.push(String(b.text))
      else if ("output" in b) parts.push(contentText(b.output))
      else parts.push(JSON.stringify(b).slice(0, 2000))
    }
  }
  return parts.filter(Boolean).join("\n")
}

const TAG_RE = /<(system-reminder|local-command-caveat|environment_context|user_instructions|permissions instructions|codex_internal_context)[^>]*>[\s\S]*?<\/\1>/g

/** One-line label for a user prompt: slash commands, notifications and injected context cleaned up. */
export function promptLabel(text: string, n = 90): string {
  const cmd = text.match(/<command-name>([\s\S]*?)<\/command-name>/)
  if (cmd) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)
    return oneLine(`${cmd[1]!.trim()} ${args ? args[1]!.trim() : ""}`, n)
  }
  const sum = text.match(/<summary>([\s\S]*?)<\/summary>/)
  if (sum && text.includes("<task-notification>")) return oneLine(sum[1]!, n)
  // the person's own words first; pasted material is noted after them
  const PASTE = /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g
  const noTags = text.replace(TAG_RE, "")
  const pasted = PASTE.test(noTags)
  const own = noTags.replace(PASTE, " ").trim()
  if (pasted) return own ? oneLine(`${oneLine(own, n)} (with pasted text)`, n + 20) : "(pasted text)"
  return own ? oneLine(own, n) : "(injected context)"
}

/** Canonical tool category, so stats and icons line up across agents' naming. */
export function toolCategory(name: string): string {
  const n = name.toLowerCase().replace(/^mcp__\w+?__/, "")
  if (/todo|^plan$|update_plan|plan_?mode/.test(n)) return "plan"
  if (/(^|_)(bash|shell|exec|run_terminal|terminal|command|run_shell|local_shell|execute)/.test(n)) return "shell"
  if (/(read|view|open_file|cat|get_file)/.test(n) && !/thread|ready/.test(n)) return "read"
  if (/(edit|write|patch|replace|str_replace|create_file|apply|multiedit|search_replace)/.test(n)) return "edit"
  if (/(grep|glob|search|find|list_dir|ls|codebase)/.test(n)) return "search"
  if (/(fetch|web|browse|url)/.test(n)) return "web"
  if (/(task|agent|subagent|delegate|spawn)/.test(n)) return "agent"
  if (/todo|plan/.test(n)) return "plan"
  return "other"
}

function pick(inp: any, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = inp?.[k]
    if (typeof v === "string" && v) return v
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string")) return v.join(" ")
  }
  return undefined
}

/** The files an apply_patch-style patch touches: "path", or "path +2 more". */
function patchFiles(text: string): string | undefined {
  const files = [...text.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)].map((m) => tildify(m[1]!.trim()))
  return files.length ? files[0] + (files.length > 1 ? ` +${files.length - 1} more` : "") : undefined
}

export function toolLabel(name: string, input: any): string {
  const patchText = typeof input === "string" ? input : typeof input?.input === "string" ? input.input : typeof input?.patch === "string" ? input.patch : ""
  if (patchText.includes("*** Begin Patch")) {
    const f = patchFiles(patchText)
    if (f) return `${name} · ${f}`
  }
  let inp = input
  if (typeof inp === "string") {
    try {
      inp = JSON.parse(inp)
    } catch {
      return inp ? `${name} · ${oneLine(inp, 70)}` : name
    }
  }
  if (!inp || typeof inp !== "object") return name
  const cat = toolCategory(name)
  let p: string | undefined
  if (cat === "shell") p = pick(inp, ["description", "command", "cmd", "CommandLine", "script"])
  else if (cat === "read" || cat === "edit")
    p = pick(inp, ["file_path", "filePath", "path", "target_file", "TargetFile", "AbsolutePath", "notebook_path", "file"])
  else if (cat === "agent") {
    const st = pick(inp, ["subagent_type", "agent", "agent_type"])
    const d = pick(inp, ["description", "prompt", "task", "message"])
    p = (st ? `[${st}] ` : "") + (d ?? "")
  } else if (cat === "search") p = pick(inp, ["pattern", "query", "Query", "regex", "glob", "path", "directory"])
  else if (cat === "web") p = pick(inp, ["url", "Url", "query"])
  if (!p) {
    for (const v of Object.values(inp)) {
      if (typeof v === "string" && v) {
        p = v
        break
      }
    }
  }
  return p ? `${name} · ${oneLine(tildify(p), 70)}` : name
}

export interface ImageRef {
  mime: string
  b64: string
}

const DATA_URL = /^data:(image\/[\w.+-]+);base64,(.+)$/s

/** Pull images out of the content shapes the agents use (Anthropic, OpenAI, AI SDK, Pi, OpenCode files). */
export function extractImages(c: any, cap = 6): ImageRef[] {
  const out: ImageRef[] = []
  const visit = (v: any, depth: number) => {
    if (out.length >= cap || v == null || depth > 5) return
    if (typeof v === "string") {
      const m = v.length > 100 && v.startsWith("data:image/") ? v.match(DATA_URL) : null
      if (m) out.push({ mime: m[1]!, b64: m[2]! })
      return
    }
    if (Array.isArray(v)) {
      for (const x of v) visit(x, depth + 1)
      return
    }
    if (typeof v !== "object") return
    const t = v.type
    if (t === "image" && v.source?.data) out.push({ mime: v.source.media_type ?? "image/png", b64: v.source.data })
    else if ((t === "image" || t === "input_image") && typeof (v.data ?? v.image ?? v.image_url) === "string") {
      const raw = v.data ?? v.image ?? v.image_url
      const m = raw.match(DATA_URL)
      if (m) out.push({ mime: m[1]!, b64: m[2]! })
      else if (raw.length > 100 && !raw.startsWith("http")) out.push({ mime: v.mimeType ?? v.mime_type ?? v.media_type ?? "image/png", b64: raw })
    } else if ((t === "file" || v.mime) && typeof v.url === "string" && v.url.startsWith("data:image/")) {
      const m = v.url.match(DATA_URL)
      if (m) out.push({ mime: m[1]!, b64: m[2]! })
    } else for (const k of ["content", "files", "source", "output", "result"]) if (k in v) visit(v[k], depth + 1)
  }
  visit(c, 0)
  return out
}
