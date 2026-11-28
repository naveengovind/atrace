/**
 * OpenAI Codex CLI: rollouts at ~/.codex/{sessions/YYYY/MM/DD,archived_sessions}/rollout-*.jsonl[.zst],
 * indexed by ~/.codex/state_5.sqlite `threads`. Envelope: {timestamp, type, payload}.
 * Turns: task_started → task_complete / turn_aborted. One LLM call = the output items between two inputs,
 * closed by token_usage_record (0.159+) or event_msg/token_count; its start is the last input's timestamp.
 * Tools pair by call_id; item_completed enriches them (exact started/completed ms, exit code, duration).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { TraceBuilder, linkChild } from "../core/builder"
import { clip, contentText, extractImages, oneLine, parseTs, toolLabel } from "../core/format"
import { JsonlTail, mtimeOf, safeJson, type Adapter, type SessionHandle, type SessionRef } from "../core/session"
import { openReadonly, zstdDecompress } from "../core/sqlite"
import { Span } from "../core/span"

const HOME = process.env.CODEX_HOME ?? join(homedir(), ".codex")

function resolveRollout(p: string | null | undefined): string | null {
  if (!p) return null
  if (existsSync(p)) return p
  if (existsSync(p + ".zst")) return p + ".zst"
  return null
}

const INJECTED = /^\s*(<environment_context>|<user_instructions>|<permissions instructions>|# AGENTS\.md|<turn_aborted>|<subagent_notification>|<codex_internal_context)/

class Rollout {
  b: TraceBuilder
  private tail: JsonlTail | null
  private loaded = false
  meta: Record<string, any> = {}
  private curLlm: Span | null = null
  private llmSeq = 0
  private lastInputTs: number | null = null
  private sawUsageRecords = false
  private lastTotal = ""
  private pendingTurnStart: number | null = null
  private lastExec: Span | null = null
  childLinks = new Map<string, string>() // spawn call_id → child thread id
  legacy = false

  constructor(readonly path: string, id: string, flat: boolean) {
    this.b = new TraceBuilder(`${flat ? "agent" : "session"}:${id}`, id, flat)
    this.tail = path.endsWith(".zst") ? null : new JsonlTail(path)
  }

  poll(): boolean {
    let lines: string[]
    if (this.tail) lines = this.tail.read()
    else {
      if (this.loaded) return false
      lines = zstdDecompress(readFileSync(this.path)).toString("utf8").split("\n")
    }
    this.loaded = true
    for (const line of lines) {
      const d = line ? safeJson(line) : undefined
      if (d && typeof d === "object") this.handle(d)
    }
    return lines.length > 0
  }

  private closeLlm() {
    this.curLlm = null
  }

  private llm(ts: number | null): Span {
    if (!this.curLlm) {
      const id = `${this.b.root.id}:resp:${++this.llmSeq}`
      this.curLlm = this.b.llm(id, ts, { start: this.lastInputTs ?? undefined, model: this.meta.model })
      this.curLlm.attrs.timing = "inferred"
      if (this.meta.effort) this.curLlm.attrs.effort = this.meta.effort
    } else this.b.llm(this.curLlm.id, ts)
    return this.curLlm
  }

  private input(ts: number | null) {
    this.closeLlm()
    if (ts != null) this.lastInputTs = ts
  }

  private handle(d: any) {
    if (d.type === undefined && d.record_type === undefined && d.id && d.timestamp && !this.meta.cwd) {
      // 2025-08 legacy header: no per-line timestamps follow
      this.legacy = true
      this.meta.started = parseTs(d.timestamp)
      return
    }
    const ts = parseTs(d.timestamp)
    const p = d.payload ?? {}
    const b = this.b
    switch (d.type) {
      case "session_meta":
        Object.assign(this.meta, { cwd: p.cwd, version: p.cli_version, source: p.source, forkedFrom: p.forked_from_id, branch: p.git?.branch })
        b.touch(ts)
        return
      case "turn_context":
        if (p.model) this.meta.model = p.model
        if (p.effort) this.meta.effort = p.effort
        return
      case "token_usage_record":
        this.sawUsageRecords = true
        return this.usage(ts, p.usage)
      case "compacted":
        b.note(ts, "compaction", "context compacted")
        return
      case "event_msg":
        return this.event(ts, p)
      case "response_item":
        return this.item(ts, p)
      default:
        b.touch(ts)
    }
  }

  private usage(ts: number | null, u: any) {
    if (!u) return
    const sp = this.curLlm ?? this.llm(ts)
    const cached = u.cached_input_tokens ?? 0
    this.b.llm(sp.id, ts, {
      usage: {
        input: Math.max(0, (u.input_tokens ?? 0) - cached), cacheRead: cached, cacheWrite: u.cache_write_input_tokens ?? 0,
        output: u.output_tokens ?? 0, reasoning: u.reasoning_output_tokens ?? 0,
      },
    })
    this.closeLlm()
  }

  private event(ts: number | null, p: any) {
    const b = this.b
    switch (p.type) {
      case "task_started":
        if (!b.flat && b.cur && !b.curClosed && !b.cur.children.some((c) => c.kind === "llm" || c.kind === "tool")) {
          // prompt arrived first (older CLI): the turn is already open
        } else if (!b.flat) {
          this.pendingTurnStart = parseTs(p.started_at) ?? ts
          b.prompt(this.pendingTurnStart, p.turn_attribution?.turn_trigger === "daemon_recovery" ? "(resumed after interruption)" : "(turn started)", { forceNewTurn: true, meta: true, origin: p.turn_attribution?.turn_trigger && p.turn_attribution.turn_trigger !== "user" ? p.turn_attribution.turn_trigger : null })
        }
        this.input(ts)
        return
      case "task_complete":
        this.closeLlm()
        b.turnEnd(parseTs(p.completed_at) ?? ts, p.duration_ms)
        return
      case "turn_aborted":
        this.closeLlm()
        b.interrupt(parseTs(p.completed_at) ?? ts)
        b.turnEnd(parseTs(p.completed_at) ?? ts, p.duration_ms)
        return
      case "token_count": {
        if (this.sawUsageRecords || !p.info?.last_token_usage) return
        const total = JSON.stringify(p.info.total_token_usage ?? {})
        if (total === this.lastTotal) return // emitted twice per response
        this.lastTotal = total
        return this.usage(ts, p.info.last_token_usage)
      }
      case "item_completed":
        return this.completed(ts, p)
      case "thread_settings_applied":
        if (p.thread_settings?.model) this.meta.model = p.thread_settings.model
        return
      default:
        b.touch(ts)
    }
  }

  /** item_completed: enrich a tool call with exact timing, or attach nested code-mode calls. */
  private completed(ts: number | null, p: any) {
    const it = p.item ?? {}
    const started = parseTs(p.started_at_ms ?? it.started_at_ms)
    const done = parseTs(p.completed_at_ms ?? it.completed_at_ms)
    if (it.type === "SubAgentActivity" && it.agent_thread_id && it.id) this.childLinks.set(it.id, it.agent_thread_id)
    const sp = it.id ? this.b.tools.get(it.id) : undefined
    const durMs = it.duration ? (it.duration.secs ?? 0) * 1000 + (it.duration.nanos ?? 0) / 1e6 : undefined
    if (sp) {
      if (started != null) sp.start = started
      if (done != null && !sp.open) sp.end = done
      if (it.exit_code != null) {
        sp.attrs.resultMeta = { ...(sp.attrs.resultMeta ?? {}), exitCode: it.exit_code }
        if (it.exit_code !== 0) sp.error = true
      }
      if (durMs != null) sp.attrs.resultMeta = { ...(sp.attrs.resultMeta ?? {}), durationMs: Math.round(durMs) }
      if (it.status === "failed" || it.error) sp.error = true
      return
    }
    // nested calls made by a code-mode `exec` cell: ids look like exec-<uuid>, no link to the cell
    if (typeof it.id === "string" && it.id.startsWith("exec-") && this.lastExec && ["CommandExecution", "McpToolCall", "FileChange", "WebSearch"].includes(it.type)) {
      const name = it.type === "McpToolCall" ? `${it.server}.${it.tool}` : it.type === "CommandExecution" ? "exec_command" : it.type
      const input = it.type === "CommandExecution" ? { command: Array.isArray(it.command) ? it.command.slice(-1)[0] : it.command } : (it.arguments ?? it.changes ?? {})
      const end = done ?? ts
      const start = started ?? (durMs != null && end != null ? end - durMs / 1000 : end)
      const child = new Span(it.id, "tool", toolLabel(name, input), start, end)
      child.attrs = { tool: name, input, output: clip(String(it.aggregated_output ?? contentText(it.result) ?? "")), resultMeta: { exitCode: it.exit_code, nested: "inside exec cell" } }
      child.error = (it.exit_code != null && it.exit_code !== 0) || it.status === "failed"
      this.lastExec.add(child)
      return
    }
    this.b.touch(ts)
  }

  private item(ts: number | null, p: any) {
    const b = this.b
    const t = p.type
    if (t === "message") {
      const text = contentText(p.content)
      if (p.role === "user") {
        this.input(ts)
        b.prompt(ts, text, { meta: INJECTED.test(text), images: extractImages(p.content) })
      } else if (p.role === "assistant") {
        const sp = this.llm(ts)
        b.llm(sp.id, ts, { text })
      } else this.input(ts) // developer/system context
      return
    }
    if (t === "reasoning") {
      const sp = this.llm(ts)
      const s = (p.summary ?? []).map((x: any) => x.text).filter(Boolean).join("\n\n")
      b.llm(sp.id, ts, { thinking: s || (p.encrypted_content ? "[encrypted reasoning]" : "") })
      return
    }
    if (t === "agent_message") {
      b.note(ts, `agent message ${p.author ?? ""}→${p.recipient ?? ""}`, contentText(p.content))
      return
    }
    if (t === "web_search_call") {
      const sp = this.llm(ts)
      const q = p.action?.query ?? p.action?.queries?.join(", ") ?? ""
      const ws = b.toolCall(`${sp.id}:ws:${b.nextId("ws")}`, ts, "web_search", { query: q }, { llmId: sp.id, server: true })
      b.toolResult(ws.id, ts, { output: p.status ?? "" })
      return
    }
    if (typeof t === "string" && t.endsWith("_output") && p.call_id) {
      this.input(ts)
      let out = p.output ?? (p.tools ? `${p.tools.length} tools loaded: ${p.tools.map((x: any) => x.name).join(", ")}` : undefined)
      let meta: any = {}
      if (typeof out === "string" && out.startsWith("{")) {
        const j = safeJson(out)
        if (j && "output" in j) {
          meta = j.metadata ?? {}
          out = j.output
        }
      }
      const text = typeof out === "string" ? out : contentText(out)
      const exit = meta.exit_code ?? Number(text.match(/(?:Process exited with code|Exit code:)\s*(-?\d+)/)?.[1] ?? NaN)
      b.toolResult(p.call_id, ts, {
        output: text, error: Number.isFinite(exit) && exit !== 0,
        meta: Number.isFinite(exit) ? { exitCode: exit } : undefined,
        durationMs: meta.duration_seconds != null ? meta.duration_seconds * 1000 : undefined,
      })
      return
    }
    if (typeof t === "string" && t.endsWith("_call") && p.call_id) {
      const sp = this.llm(ts)
      let input: any = p.arguments ?? p.input ?? p.action
      if (typeof input === "string" && p.arguments != null) input = safeJson(input) ?? input
      const name = p.namespace && p.namespace !== "functions" ? `${p.namespace}.${p.name}` : (p.name ?? t.replace(/_call$/, ""))
      const tool = b.toolCall(p.call_id, ts, name, typeof input === "string" ? { input } : input, { llmId: sp.id })
      if (p.name === "exec") this.lastExec = tool
      return
    }
    b.touch(ts)
  }
}

interface ThreadRow {
  created?: number
  id: string
  path: string
  title: string
  cwd: string
  updated: number
  model?: string
  parent?: string
}

function threadIndex(): Map<string, ThreadRow> {
  const m = new Map<string, ThreadRow>()
  const dbPath = join(HOME, "state_5.sqlite")
  if (!existsSync(dbPath)) return m
  const db = openReadonly(dbPath)
  try {
    const titles = new Map<string, string>()
    try {
      for (const line of readFileSync(join(HOME, "session_index.jsonl"), "utf8").split("\n")) {
        const d = line ? safeJson(line) : null
        if (d?.id && d.thread_name) titles.set(d.id, d.thread_name)
      }
    } catch {}
    const rows = db.query("select id, rollout_path, created_at_ms, updated_at_ms, cwd, title, first_user_message, model, source from threads").all() as any[]
    for (const r of rows) {
      const path = resolveRollout(r.rollout_path)
      if (!path) continue
      let parent: string | undefined
      const src = safeJson(r.source ?? "") ?? r.source
      let kindTag = ""
      if (src && typeof src === "object" && src.subagent) {
        parent = src.subagent?.thread_spawn?.parent_thread_id
        if (!parent) kindTag = `[${typeof src.subagent === "string" ? src.subagent : (src.subagent.other ?? "subagent")}] `
      }
      const first = String(r.first_user_message ?? "")
      m.set(r.id, {
        id: r.id, path, cwd: r.cwd ?? "", updated: (r.updated_at_ms ?? 0) / 1000, created: (r.created_at_ms ?? 0) / 1000, model: r.model ?? undefined, parent,
        title: kindTag + (titles.get(r.id) || (r.title && !String(r.title).startsWith("Generate a concise thread title") ? r.title : "") || oneLine(first, 120)),
      })
    }
  } finally {
    db.close()
  }
  return m
}

/** Rollout files missing from the index (old CLI versions, or no state db). */
function scanRollouts(known: Set<string>): ThreadRow[] {
  const out: ThreadRow[] = []
  const walk = (dir: string, depth: number) => {
    let ents
    try {
      ents = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const p = join(dir, e.name)
      if (e.isDirectory() && depth > 0) walk(p, depth - 1)
      else if (e.name.startsWith("rollout-") && /\.jsonl(\.zst)?$/.test(e.name)) {
        const id = e.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1] ?? e.name
        if (known.has(id)) continue
        const st = statSync(p)
        out.push({ id, path: p, title: "(not in Codex's index)", cwd: "", updated: st.mtimeMs / 1000 })
      }
    }
  }
  walk(join(HOME, "sessions"), 3)
  walk(join(HOME, "archived_sessions"), 0)
  return out
}

class CodexSession implements SessionHandle {
  main: Rollout
  children = new Map<string, Rollout>()
  private index: Map<string, ThreadRow> | null = null

  constructor(readonly ref: SessionRef) {
    this.main = new Rollout(ref.loc.path, ref.id, false)
  }
  get root() {
    return this.main.b.root
  }

  poll(): boolean {
    let changed = this.main.poll()
    this.index ??= threadIndex()
    changed = this.linkKids(this.main, this.ref.id, this.root, 0) || changed
    return changed
  }

  /** Children: explicit SubAgentActivity links first, then the index's parent links matched to spawn calls in order. */
  private linkKids(parent: Rollout, parentId: string, parentRoot: Span, depth: number): boolean {
    if (depth > 4) return false
    let changed = false
    // a fork's replayed history contains its parent's spawn records, so only trust the index for forks
    const links = new Map(parent.meta.forkedFrom ? [] : parent.childLinks)
    const linked = new Set(links.values())
    const kids = [...this.index!.values()].filter((t) => t.parent === parentId && !linked.has(t.id)).sort((a, b) => (a.created ?? 0) - (b.created ?? 0))
    const freeSpawns = [...parent.b.tools.values()]
      .filter((t) => /spawn_agent/.test(t.attrs.tool ?? "") && !links.has(t.id))
      .sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
    kids.forEach((k, i) => links.set(freeSpawns[i]?.id ?? `root:${k.id}`, k.id))
    for (const [callId, childId] of links) {
      if (childId === parentId) continue
      let c = this.children.get(childId)
      if (c && c.b.root.parent && c.b.root.parent !== (parent.b.tools.get(callId) ?? parentRoot)) continue // already placed
      if (!c) {
        const row = this.index!.get(childId)
        if (!row) continue
        c = new Rollout(row.path, childId, true)
        this.children.set(childId, c)
        c.poll()
        const r = c.b.root
        if (c.meta.forkedFrom) {
          // a forked child's rollout only replays the parent's history; its own work isn't on disk
          r.children = []
          r.attrs.fork = true
          r.attrs.prompt = "Forked thread: its rollout only contains the parent's replayed history, so there is nothing of its own to show."
          r.start = row.created ?? c.b.firstTs
          r.end = row.updated ?? c.b.lastTs
        } else {
          r.start = c.b.firstTs
          r.end = c.b.lastTs
        }
        r.attrs.agentType = "codex subagent"
        linkChild(parent.b.tools.get(callId) ?? parentRoot, r, `subagent · ${row.title || childId}`)
        changed = true
      } else if (!c.meta.forkedFrom && c.poll()) {
        c.b.root.end = c.b.lastTs
        changed = true
      }
      changed = this.linkKids(c, childId, c.b.root, depth + 1) || changed
    }
    return changed
  }

  meta() {
    const m = this.main.meta
    const notes: string[] = ["LLM call start times are inferred (the preceding input's timestamp)"]
    if (this.main.legacy) notes.unshift("2025-08 rollout format: no per-event timestamps, so there is no timeline")
    if (m.forkedFrom) notes.push("forked thread: early history is replayed from the parent")
    return {
      title: this.ref.title, cwd: m.cwd ?? this.ref.cwd, branch: m.branch, model: m.model ?? this.ref.loc.model,
      version: m.version ? `Codex ${m.version}` : "Codex", notes,
    }
  }

  lastWrite() {
    return Math.max(mtimeOf(this.ref.loc.path), ...[...this.children.values()].map((c) => mtimeOf(c.path)))
  }
}

export const codex: Adapter = {
  id: "codex",
  label: "Codex",
  color: "#10a37f",
  discover() {
    const idx = threadIndex()
    const rows = [...idx.values(), ...scanRollouts(new Set(idx.keys()))]
    const out: SessionRef[] = []
    for (const r of rows) {
      if (r.parent) continue // subagent threads appear under their parent
      if (r.title.startsWith("Generate a concise thread title")) continue
      let size = 0
      try {
        size = statSync(r.path).size
      } catch {
        continue
      }
      out.push({ agent: "codex", id: r.id, title: r.title || "(untitled)", cwd: r.cwd, updated: r.updated || mtimeOf(r.path), size, loc: { path: r.path, model: r.model } })
    }
    return out
  },
  open(ref) {
    return new CodexSession(ref)
  },
}
