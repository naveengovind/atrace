import { fmtDur, humanTokens, tildify } from "../core/format"
import { aggregate, Span, spanDuration, type Usage } from "../core/span"
import type { Line, Seg } from "./lines"
import { padEnd, wrap } from "./lines"
import { KIND_COLOR, KIND_LABEL, T } from "./theme"

const KEY_W = 13

function clock(ts: number | null | undefined): string {
  if (ts == null) return "—"
  const d = new Date(ts * 1000)
  const p = (n: number, w = 2) => String(n).padStart(w, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

class DetailBuilder {
  lines: Line[] = []
  constructor(readonly w: number, readonly full: boolean) {}

  blank() {
    this.lines.push([])
  }
  kv(k: string, v: any, color: string = T.text) {
    if (v == null || v === "" || (Array.isArray(v) && !v.length)) return
    const s = typeof v === "string" ? v : typeof v === "number" ? v.toLocaleString() : JSON.stringify(v)
    const parts = wrap(s, this.w - KEY_W - 1, this.full ? Infinity : 6)
    parts.forEach((p, i) => this.lines.push([{ t: padEnd(i ? "" : k, KEY_W), fg: T.muted }, { t: " " + p, fg: color }]))
  }
  section(title: string, color: string) {
    this.blank()
    const rule = "─".repeat(Math.max(2, this.w - title.length - 4))
    this.lines.push([{ t: "─ ", fg: T.faint }, { t: title, fg: color, b: true }, { t: " " + rule, fg: T.faint }])
  }
  text(s: string, fg: string = T.text, opts: { italic?: boolean; limit?: number } = {}) {
    const limit = this.full ? Infinity : (opts.limit ?? 60)
    const rows = wrap(s, this.w, limit + 1)
    for (const r of rows.slice(0, limit)) this.lines.push([{ t: r, fg, i: opts.italic }])
    if (rows.length > limit) this.lines.push([{ t: `… more — press o to expand`, fg: T.muted, i: true }])
  }
  code(s: string, fg: string = T.text, limit = 40) {
    const lim = this.full ? Infinity : limit
    const rows = wrap(s, this.w - 2, lim + 1)
    for (const r of rows.slice(0, lim)) this.lines.push([{ t: "▎ ", fg: T.faint, bg: T.code }, { t: padEnd(r, this.w - 2), fg, bg: T.code }])
    if (rows.length > lim) this.lines.push([{ t: `… more — press o to expand`, fg: T.muted, i: true }])
  }
  json(v: any, limit = 40) {
    let s: string
    try {
      s = typeof v === "string" ? v : JSON.stringify(v, null, 2)
    } catch {
      s = String(v)
    }
    this.code(s ?? "", T.text, limit)
  }
}

function tokenLine(u: Usage | undefined): string | undefined {
  if (!u) return undefined
  const parts = [`out ${u.output.toLocaleString()}`]
  if (u.reasoning) parts.push(`reasoning ${u.reasoning.toLocaleString()}`)
  parts.push(`in ${u.input.toLocaleString()}`)
  if (u.cacheRead) parts.push(`cache read ${u.cacheRead.toLocaleString()}`)
  if (u.cacheWrite) parts.push(`cache write ${u.cacheWrite.toLocaleString()}`)
  return parts.join(" · ")
}

export function detailLines(sp: Span, w: number, now: number | null, full = false): Line[] {
  const d = new DetailBuilder(w, full)
  const color = sp.error ? T.error : KIND_COLOR[sp.kind] ?? T.text
  const head: Seg[] = [{ t: ` ${KIND_LABEL[sp.kind] ?? sp.kind} `, fg: T.bg, bg: color, b: true }, { t: " " }]
  head.push({ t: sp.name, fg: T.bright, b: true })
  d.lines.push(head)
  const flags: Seg[] = []
  if (sp.error) flags.push({ t: " ERROR ", fg: T.bg, bg: T.error, b: true }, { t: " " })
  if (sp.open) flags.push({ t: " RUNNING / UNFINISHED ", fg: T.bg, bg: T.warn, b: true })
  if (flags.length) d.lines.push(flags)
  d.blank()

  const turn = sp.turn()
  const dur = spanDuration(sp, now)
  d.kv("start", clock(sp.start))
  d.kv("end", clock(sp.kind === "turn" || sp.kind === "agent" ? sp.subtreeEnd() : sp.end))
  d.kv("duration", fmtDur(dur) + (sp.kind === "tool" ? "  (wall time, includes approval waits)" : ""), T.bright)
  if (turn && turn !== sp && sp.start != null && turn.start != null)
    d.kv("offset", `+${fmtDur(sp.start - turn.start)} into turn ${turn.attrs.index}`)

  if (sp.kind === "llm") {
    const a = sp.attrs
    d.kv("model", a.model, T.llm)
    d.kv("timing", a.timing === "exact" ? "exact (request start recorded)" : "inferred from the previous event", a.timing === "exact" ? T.ok : T.warn)
    d.kv("tokens", tokenLine(a.usage))
    if (a.usage) d.kv("context", `${(a.usage.input + a.usage.cacheRead + a.usage.cacheWrite).toLocaleString()} tokens`)
    d.kv("stop reason", a.stopReason)
    d.kv("tools called", (a.calls ?? []).join(", "), T.tool)
    d.kv("thinking time", a.thinkingMs ? fmtDur(a.thinkingMs / 1000) : undefined)
    for (const k of ["effort", "querySource", "advisor", "requestId", "provider", "agentName", "cost"]) d.kv(k, a[k])
    d.kv("error", a.error, T.error)
    const th = (a.thinking ?? []).filter(Boolean)
    if (th.length) {
      d.section("thinking", T.llm)
      d.text(th.join("\n\n"), T.muted, { italic: true, limit: 40 })
    }
    const tx = (a.text ?? []).filter(Boolean)
    if (tx.length) {
      d.section("response", T.llm)
      d.text(tx.join("\n\n"), T.text, { limit: 60 })
    }
  } else if (sp.kind === "tool" || sp.kind === "server") {
    const a = sp.attrs
    d.kv("tool", a.tool, T.tool)
    d.kv("call id", sp.id.length < 80 ? sp.id : undefined)
    for (const [k, v] of Object.entries(a.resultMeta ?? {}).slice(0, 12)) if (k !== "prompt") d.kv(k, v)
    let inp = a.input
    if (typeof inp === "string") {
      try {
        inp = JSON.parse(inp)
      } catch {}
    }
    d.section("input", T.tool)
    const cmd = inp && typeof inp === "object" ? (inp.command ?? inp.cmd ?? inp.CommandLine) : undefined
    if (cmd != null) {
      if (inp.description) d.text(String(inp.description), T.muted, { italic: true, limit: 3 })
      d.code(Array.isArray(cmd) ? cmd.join(" ") : String(cmd), T.bright)
      const rest = Object.fromEntries(Object.entries(inp).filter(([k]) => !["command", "cmd", "CommandLine", "description"].includes(k)))
      if (Object.keys(rest).length) d.json(rest, 12)
    } else if (inp && typeof inp === "object" && ("old_string" in inp || "oldString" in inp)) {
      d.text(tildify(inp.file_path ?? inp.filePath ?? ""), T.bright, { limit: 2 })
      d.code(String(inp.old_string ?? inp.oldString ?? ""), T.error, 30)
      d.code(String(inp.new_string ?? inp.newString ?? ""), T.ok, 30)
    } else if (inp && typeof inp === "object" && typeof inp.prompt === "string") {
      for (const [k, v] of Object.entries(inp)) if (k !== "prompt") d.kv(k, v)
      d.text(inp.prompt, T.text, { limit: 30 })
    } else d.json(inp)
    if (a.output != null) {
      d.section(sp.error ? "output (error)" : "output", sp.error ? T.error : T.tool)
      d.code(String(a.output), sp.error ? T.error : T.text, 60)
    }
    if (a.error && typeof a.error === "string") d.text(a.error, T.error, { limit: 10 })
  } else if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const g = aggregate(sp)
    if (sp.kind === "agent") {
      const m = sp.attrs.agentMeta ?? {}
      d.kv("agent type", m.agentType ?? sp.attrs.agentType, T.agent)
      d.kv("description", m.description)
      d.kv("model", m.model ?? sp.attrs.model)
      d.kv("agent id", sp.attrs.agentId)
      d.kv("fork", sp.attrs.fork ? "yes (inherits the parent's context)" : undefined)
    }
    if (sp.kind === "turn") {
      d.kv("origin", sp.attrs.origin)
      if (sp.attrs.reportedDurationMs != null) d.kv("reported", fmtDur(sp.attrs.reportedDurationMs / 1000) + "  (agent's own turn timer)")
      d.kv("interrupted", sp.attrs.interrupted ? "yes" : undefined, T.warn)
    }
    d.kv("LLM calls", `${g.llm}   Σ ${fmtDur(g.llmTime)}`, T.llm)
    d.kv("tool calls", `${g.tool}   Σ ${fmtDur(g.toolTime)}`, T.tool)
    d.kv("subagents", g.agent || undefined, T.agent)
    d.kv("errors", g.errors || undefined, T.error)
    d.kv("tokens", tokenLine(g.tokens))
    d.kv("models", [...g.models].map(([m, n]) => `${m} ×${n}`).join(", "))
    if (g.byTool.size) {
      d.section("tools", T.tool)
      const top = [...g.byTool].sort((a, b) => b[1].total - a[1].total).slice(0, 8)
      for (const [name, t] of top)
        d.lines.push([
          { t: padEnd(name, 22), fg: T.tool },
          { t: `×${t.n}`.padStart(5), fg: T.text },
          { t: fmtDur(t.total).padStart(9), fg: T.bright },
          { t: t.err ? `  ${t.err} err` : "", fg: T.error },
        ])
    }
    if (sp.attrs.prompt) {
      d.section("prompt", T.turn)
      d.text(sp.attrs.prompt, T.text, { limit: 40 })
    }
  } else if (sp.kind === "hook") {
    const h = sp.attrs.hook
    if (h) {
      d.kv("event", h.hookEvent)
      d.kv("hook", h.hookName)
      d.kv("exit code", h.exitCode)
      if (h.command) {
        d.section("command", T.hook)
        d.code(h.command, T.text, 12)
      }
      for (const k of ["stdout", "stderr", "content"])
        if (h[k] && String(h[k]).trim() && String(h[k]).trim() !== "{}") {
          d.section(k, T.hook)
          d.code(String(h[k]), T.text, 20)
        }
    }
    for (const i of sp.attrs.hooks ?? [])
      d.lines.push([{ t: fmtDur((i.durationMs ?? 0) / 1000).padStart(8) + "  ", fg: T.bright }, { t: String(i.command ?? ""), fg: T.muted }])
  } else if (sp.kind === "event") {
    d.section("content", T.event)
    d.text(sp.attrs.text ?? "", T.text, { limit: 60 })
  }
  return d.lines
}

export { humanTokens }
