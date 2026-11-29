/**
 * Claude Code: ~/.claude/projects/<project>/<session>.jsonl  (+ <session>/subagents/agent-*.jsonl)
 * Timing: api-request record = exact LLM start; tool_use → tool_result; turn_duration ends turns;
 * hooks carry durationMs; subagents link via agent-*.meta.json toolUseId.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { TraceBuilder, linkChild } from "../core/builder"
import { contentText, extractImages, oneLine, parseTs } from "../core/format"
import type { Usage } from "../core/span"
import { Span } from "../core/span"
import { JsonlTail, mtimeOf, peekFile, safeJson, type Adapter, type SessionHandle, type SessionRef } from "../core/session"

const SKIP = ['{"type":"api-request-blob"', '{"type":"api-request-shape"', '{"type":"file-history']

export function claudeRoot() {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects")
}

export function claudeUsage(u: any): Usage | undefined {
  if (!u) return undefined
  return {
    input: u.input_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    reasoning: u.output_tokens_details?.thinking_tokens ?? 0,
  }
}

class ClaudeTranscript {
  b: TraceBuilder
  tail: JsonlTail
  apiReq = new Map<string, [number | null, string | null]>()
  title: string | null = null
  customTitle: string | null = null
  meta: Record<string, any> = {}
  private forkReplay = false

  constructor(readonly path: string, flat: boolean) {
    const stem = path.split("/").pop()!.replace(/\.jsonl$/, "")
    this.b = new TraceBuilder(`${flat ? "agent" : "session"}:${stem}`, stem, flat)
    this.tail = new JsonlTail(path)
  }

  poll(): boolean {
    const lines = this.tail.read()
    for (const line of lines) {
      if (!line || SKIP.some((p) => line.startsWith(p))) continue
      const d = safeJson(line)
      if (d && typeof d === "object") this.handle(d)
    }
    return lines.length > 0
  }

  private handle(d: any) {
    const typ = d.type
    if (typ === "fork-context-ref") {
      // forks replay the parent's spawning tool_use/tool_result before their own directive
      this.forkReplay = true
      this.b.root.attrs.fork = true
      return
    }
    if (this.forkReplay) {
      if (typ === "assistant") return
      if (typ === "user") {
        const c = d.message?.content
        if (Array.isArray(c) && c.some((x: any) => x?.type === "tool_result")) return
        this.forkReplay = false
      }
    }
    const ts = parseTs(d.timestamp)
    if (!this.meta.cwd && d.cwd)
      this.meta = { cwd: d.cwd, branch: d.gitBranch, version: d.version, entrypoint: d.entrypoint }
    const b = this.b
    switch (typ) {
      case "assistant":
        return this.assistant(d, ts)
      case "user":
        return this.user(d, ts)
      case "api-request":
        this.apiReq.set(d.id, [ts, d.querySource ?? null])
        return
      case "system":
        return this.system(d, ts)
      case "attachment": {
        const a = d.attachment ?? {}
        if (String(a.type ?? "").startsWith("hook") && a.durationMs != null)
          b.hook(ts, a.hookName ?? a.hookEvent ?? "hook", a.durationMs, {
            id: d.uuid, toolId: a.toolUseID, attrs: { hook: a },
            error: String(a.type).includes("error") || (a.exitCode != null && a.exitCode !== 0),
          })
        b.touch(ts)
        return
      }
      case "ai-title":
        this.title = d.aiTitle ?? this.title
        return
      case "custom-title":
        this.customTitle = d.customTitle ?? this.customTitle
        return
      case "summary":
        this.title ??= d.summary
        return
      default:
        b.touch(ts)
    }
  }

  /** the newest code-mode REPL call: tool calls its scripts make are replayed into the transcript after it */
  private lastRepl: string | null = null

  private assistant(d: any, ts: number | null) {
    const msg = d.message ?? {}
    const content0 = typeof msg.content === "string" ? [] : (msg.content ?? [])
    // A code-mode script's own tool calls, replayed as "<synthetic>" virtual messages (tool ids repl_…):
    // not model calls. File each call under the REPL step that ran it.
    const replayed = msg.model === "<synthetic>" && (d.isVirtual || content0.some((b: any) => b?.type === "tool_use" && String(b.id).startsWith("repl_")))
    if (replayed && this.lastRepl) {
      for (const blk of content0)
        if (blk?.type === "tool_use")
          this.b.toolCall(blk.id ?? this.b.nextId("tool"), ts, blk.name ?? "tool", blk.input, { parentToolId: this.lastRepl, attrs: { ranBy: "REPL" } })
      return
    }
    const id = msg.id ?? d.uuid ?? this.b.nextId("msg")
    const req = d.requestRef ? this.apiReq.get(d.requestRef) : undefined
    const content = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : (msg.content ?? [])
    const sp = this.b.llm(id, ts, {
      // <synthetic> messages are generated locally (errors, "no response"), not model calls
      start: req?.[0] ?? (msg.model === "<synthetic>" ? ts ?? undefined : undefined),
      model: msg.model,
      usage: claudeUsage(msg.usage),
      stopReason: msg.stop_reason ?? undefined,
      error: d.isApiErrorMessage || d.error ? (d.error ?? "API error") : undefined,
      attrs: {
        requestId: d.requestId, ...(req?.[1] ? { querySource: req[1] } : {}),
        ...(d.effort ? { effort: d.effort } : {}), ...(d.advisorModel ? { advisor: d.advisorModel } : {}),
      },
    })
    if (d.thinkingDurationMs) sp.attrs.thinkingMs = (sp.attrs.thinkingMs ?? 0) + d.thinkingDurationMs
    for (const blk of content) {
      if (!blk || typeof blk !== "object") continue
      const t = blk.type
      if (t === "thinking") this.b.llm(id, ts, { thinking: blk.thinking || "" })
      else if (t === "redacted_thinking") this.b.llm(id, ts, { thinking: "[redacted thinking]" })
      else if (t === "text") this.b.llm(id, ts, { text: blk.text || "" })
      else if (t === "tool_use") {
        this.b.toolCall(blk.id ?? this.b.nextId("tool"), ts, blk.name ?? "tool", blk.input, { llmId: id })
        if (blk.name === "REPL") this.lastRepl = blk.id
      }
      else if (t === "server_tool_use")
        this.b.toolCall(blk.id ?? this.b.nextId("srv"), ts, blk.name ?? "server_tool", blk.input, { llmId: id, server: true })
      else if (typeof t === "string" && t.endsWith("_tool_result")) this.serverResult(blk, ts)
    }
  }

  /** A server tool's result (web search, advisor…). Some arrive encrypted: say so instead of showing nothing. */
  private serverResult(blk: any, ts: number | null) {
    const c = blk.content
    const kind = typeof c?.type === "string" ? c.type : ""
    if (kind.endsWith("redacted_result") || c?.encrypted_content) {
      const name = blk.type.replace(/_tool_result$/, "")
      this.b.toolResult(blk.tool_use_id, ts, {
        output: `The ${name} reply isn't in the transcript in readable form: the API returns it encrypted and Claude Code saves only that (${kind || "encrypted_content"}), so no viewer can show it. The model that called it still received the reply.`,
      })
    } else if (kind.endsWith("_tool_result_error") || kind.endsWith("_error")) {
      const code = String(c?.error_code ?? "error")
      const why: Record<string, string> = { execution_time_exceeded: "it took too long", unavailable: "the service was unavailable", too_many_requests: "too many requests", max_uses_exceeded: "it was used too many times" }
      this.b.toolResult(blk.tool_use_id, ts, { output: `Failed: ${why[code] ?? code.replace(/_/g, " ")} (${code})`, error: code })
    } else this.b.toolResult(blk.tool_use_id, ts, { output: contentText(c) })
  }

  private user(d: any, ts: number | null) {
    const content = d.message?.content
    const results = Array.isArray(content) ? content.filter((x: any) => x?.type === "tool_result") : []
    if (results.length) {
      const tur = d.toolUseResult
      for (const r of results) {
        const meta: Record<string, any> = {}
        if (tur && typeof tur === "object" && !Array.isArray(tur) && results.length === 1)
          for (const [k, v] of Object.entries(tur))
            if (typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && v.length < 300)) meta[k] = v
        // replayed REPL calls leave `content` empty and keep the output in toolUseResult
        const out = contentText(r.content) || (results.length === 1 ? resultText(tur) : "")
        const sp = this.b.toolResult(r.tool_use_id, ts, {
          output: out, error: r.is_error ? (typeof tur === "string" ? tur : true) : false, meta,
          images: extractImages(r.content),
        })
        if (sp && meta.agentId) sp.attrs.agentId = meta.agentId
        // a REPL script's calls are replayed after the fact: their timestamps are the replay, not the run
        if (sp?.attrs.ranBy === "REPL") (sp.start = null), (sp.end = null), (sp.attrs.timing = "not recorded (replayed from a REPL script)")
        // recorded edit hunks (real line numbers); the full original file is not kept
        if (sp && results.length === 1 && Array.isArray(tur?.structuredPatch) && tur.structuredPatch.length)
          sp.attrs.patch = tur.structuredPatch.slice(0, 50)
      }
      return
    }
    this.b.prompt(ts, contentText(content), { id: d.uuid, origin: d.origin?.kind ?? null, meta: !!d.isMeta, images: extractImages(content) })
  }

  private system(d: any, ts: number | null) {
    const st = d.subtype
    if (st === "turn_duration") this.b.turnEnd(ts, d.durationMs)
    else if (st === "stop_hook_summary") {
      const infos: any[] = d.hookInfos ?? []
      if (infos.length && ts != null) {
        const dur = Math.max(0, ...infos.map((i) => i.durationMs ?? 0))
        this.b.hook(ts, `Stop ×${infos.length}`, dur, { id: d.uuid, error: !!d.hookErrors?.length, attrs: { hooks: infos } })
      }
    } else if (["compact_boundary", "api_error", "local_command", "informational", "error"].includes(st)) {
      const text = contentText(d.content) || st
      this.b.note(ts, st, text, { id: d.uuid, error: st === "api_error" || st === "error" || d.level === "error" })
    } else this.b.touch(ts)
  }
}

class ClaudeSession implements SessionHandle {
  main: ClaudeTranscript
  subs = new Map<string, ClaudeTranscript>()
  subMeta = new Map<string, any>()
  subDir: string
  private orphans: Span | null = null

  constructor(readonly ref: SessionRef) {
    this.main = new ClaudeTranscript(ref.loc, false)
    this.subDir = join(ref.loc.replace(/\.jsonl$/, ""), "subagents")
  }
  get root() {
    return this.main.b.root
  }

  poll(): boolean {
    let changed = this.main.poll()
    if (existsSync(this.subDir)) {
      for (const f of readdirSync(this.subDir).sort()) {
        if (!f.startsWith("agent-") || !f.endsWith(".jsonl")) continue
        const p = join(this.subDir, f)
        let t = this.subs.get(p)
        if (!t) this.subs.set(p, (t = new ClaudeTranscript(p, true)))
        if (!this.subMeta.get(p)?.finished) {
          try {
            this.subMeta.set(p, JSON.parse(readFileSync(p.replace(/\.jsonl$/, ".meta.json"), "utf8")))
          } catch {
            if (!this.subMeta.has(p)) this.subMeta.set(p, {})
          }
        }
        changed = t.poll() || changed
      }
    }
    if (changed) this.link()
    return changed
  }

  private link() {
    const tools = new Map<string, Span>()
    const byAgent = new Map<string, Span>()
    for (const t of [this.main, ...this.subs.values()]) {
      for (const [k, v] of t.b.tools) {
        if (!tools.has(k)) tools.set(k, v) // parent definition wins over replays
        if (v.attrs.agentId) byAgent.set(v.attrs.agentId, v)
      }
    }
    for (const [p, t] of this.subs) {
      const m = this.subMeta.get(p) ?? {}
      const agentId = p.split("/").pop()!.replace(/^agent-|\.jsonl$/g, "")
      const r = t.b.root
      r.start = t.b.firstTs
      r.end = t.b.lastTs
      const desc = m.description || oneLine(r.attrs.prompt ?? "", 60)
      r.attrs.agentId = agentId
      r.attrs.agentMeta = m
      const host = tools.get(m.toolUseId) ?? byAgent.get(agentId) ?? this.orphanBucket()
      linkChild(host, r, `${m.agentType ?? "agent"}${desc ? " · " + desc : ""}`)
    }
    if (this.orphans && !this.orphans.children.length) {
      this.root.children.splice(this.root.children.indexOf(this.orphans), 1)
      this.orphans.parent = null
      this.orphans = null
    }
  }

  private orphanBucket(): Span {
    if (!this.orphans) {
      this.orphans = new Span("orphans", "turn", "Unlinked subagents", null)
      this.orphans.attrs = { index: 0, prompt: "Subagent transcripts whose parent tool call was not found" }
      this.root.add(this.orphans)
    }
    return this.orphans
  }

  meta() {
    const m = this.main.meta
    return {
      title: this.main.customTitle ?? this.main.title ?? this.ref.title,
      cwd: m.cwd, branch: m.branch, version: m.version ? `Claude Code ${m.version}` : undefined,
    }
  }

  lastWrite() {
    let t = mtimeOf(this.ref.loc)
    for (const p of this.subs.keys()) t = Math.max(t, mtimeOf(p))
    return t
  }
}

function peekTitle(path: string): { title: string; cwd: string } {
  let ai: string | null = null, custom: string | null = null, first = "", cwd = ""
  try {
    const { head, tail } = peekFile(path)
    for (const line of (head + "\n" + tail).split("\n")) {
      if (!line.startsWith("{") || line.startsWith('{"type":"api-request')) continue
      const d = safeJson(line)
      if (!d) continue
      if (d.type === "ai-title") ai = d.aiTitle ?? ai
      else if (d.type === "custom-title") custom = d.customTitle ?? custom
      else if (d.type === "summary") ai ??= d.summary
      if (!cwd && d.cwd) cwd = d.cwd
      if (!first && d.type === "user" && !d.isMeta) {
        const c = d.message?.content
        if (typeof c === "string" || (Array.isArray(c) && !c.some((x: any) => x?.type === "tool_result"))) {
          const t = contentText(c).trim()
          if (t && !t.startsWith("<")) first = oneLine(t, 120)
        }
      }
    }
  } catch {}
  return { title: custom ?? ai ?? (first || "(untitled)"), cwd }
}

/** A tool's output from Claude Code's structured toolUseResult (stdout/stderr, a file read, text). */
function resultText(tur: any): string {
  if (tur == null) return ""
  if (typeof tur === "string") return tur
  if (typeof tur !== "object") return String(tur)
  if (typeof tur.stdout === "string" || typeof tur.stderr === "string") return [tur.stdout, tur.stderr].filter((x) => x && String(x).trim()).join("\n")
  if (typeof tur.file?.content === "string") return tur.file.content
  if (typeof tur.content === "string") return tur.content
  if (Array.isArray(tur.content)) return contentText(tur.content)
  try {
    return JSON.stringify(tur, null, 2).slice(0, 20000)
  } catch {
    return ""
  }
}

export const claude: Adapter = {
  id: "claude",
  label: "Claude Code",
  color: "#d97757",
  discover() {
    const root = claudeRoot()
    const out: SessionRef[] = []
    if (!existsSync(root)) return out
    for (const proj of readdirSync(root)) {
      const dir = join(root, proj)
      let files: string[]
      try {
        files = readdirSync(dir)
      } catch {
        continue
      }
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue
        const p = join(dir, f)
        const st = statSync(p)
        if (!st.size) continue
        const { title, cwd } = peekTitle(p)
        out.push({ agent: "claude", id: f.replace(/\.jsonl$/, ""), title: title || "(untitled)", cwd, updated: st.mtimeMs / 1000, size: st.size, loc: p })
      }
    }
    return out
  },
  open(ref) {
    return new ClaudeSession(ref)
  },
}
