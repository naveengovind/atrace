/** Observation detail panel: header + metric pills, Preview/JSON tabs, Input / Output / Metadata cards. */
import { fmtDur, humanTokens, tildify } from "../core/format"
import { aggregate, Span, spanDuration, type Usage } from "../core/span"
import type { Line, Seg } from "./lines"
import { padEnd, width, wrap } from "./lines"
import { badge } from "./tree"
import { T, TYPE } from "./theme"

export type DetailTab = "preview" | "json"

function clock(ts: number | null | undefined): string {
  if (ts == null) return "—"
  const d = new Date(ts * 1000)
  const p = (n: number, w = 2) => String(n).padStart(w, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

interface Msg {
  role: string
  name?: string
  text?: string
  code?: string
  italic?: boolean
  error?: boolean
}

const ROLE_COLOR: Record<string, string> = {
  user: "#93c5fd", assistant: "#d8b4fe", tool: "#fdba74", system: "#a1a1aa", reasoning: "#a1a1aa", tool_call: "#fdba74",
}

class Panel {
  lines: Line[] = []
  constructor(readonly w: number, readonly full: boolean) {}

  push(l: Line) {
    this.lines.push(l)
  }
  blank() {
    this.lines.push([])
  }

  /** Wrap a list of pills onto as many lines as needed. */
  pills(items: Seg[][]) {
    let line: Seg[] = []
    let used = 0
    for (const p of items) {
      const pw = p.reduce((a, s) => a + width(s.t), 0)
      if (used && used + pw + 1 > this.w) {
        this.lines.push(line)
        line = []
        used = 0
      }
      if (used) {
        line.push({ t: " " })
        used++
      }
      line.push(...p)
      used += pw
    }
    if (line.length) this.lines.push(line)
  }

  /** A bordered card with a title, containing already-built lines (each at most w-4 wide). */
  card(title: string, body: Line[], titleColor: string = T.muted, right = "") {
    const w = this.w
    const inner = w - 4
    const rule = Math.max(1, w - width(title) - width(right) - 5)
    this.lines.push([
      { t: "╭─ ", fg: T.border }, { t: title, fg: titleColor, b: true }, { t: " " + "─".repeat(rule), fg: T.border },
      { t: right, fg: T.faint }, { t: "╮", fg: T.border },
    ])
    for (const l of body.length ? body : [[{ t: "—", fg: T.faint }]]) {
      const segs: Seg[] = []
      let used = 0
      for (const s of l) {
        const sw = width(s.t)
        if (used + sw > inner) {
          segs.push({ ...s, t: padEnd(s.t, inner - used) })
          used = inner
          break
        }
        segs.push(s)
        used += sw
      }
      const fillBg = l.length && l[l.length - 1]?.bg ? l[l.length - 1]!.bg : undefined
      this.lines.push([{ t: "│ ", fg: T.border }, ...segs, { t: " ".repeat(Math.max(0, inner - used)), bg: fillBg }, { t: " │", fg: T.border }])
    }
    this.lines.push([{ t: "╰" + "─".repeat(w - 2) + "╯", fg: T.border }])
  }

  /** Lines for chat-style messages inside a card. */
  messages(msgs: Msg[], limit = 40): Line[] {
    const inner = this.w - 4
    const out: Line[] = []
    const lim = this.full ? Infinity : limit
    msgs.forEach((m, i) => {
      if (i) out.push([])
      out.push([{ t: m.role, fg: m.error ? T.error : (ROLE_COLOR[m.role] ?? T.muted), b: true }, ...(m.name ? [{ t: "  " + m.name, fg: T.muted }] : [])])
      if (m.text != null && m.text !== "") {
        const rows = wrap(m.text, inner, lim + 1)
        for (const r of rows.slice(0, lim)) out.push([{ t: r, fg: m.error ? T.error : m.italic ? T.muted : T.text, i: m.italic }])
        if (rows.length > lim) out.push([{ t: "… press o to expand", fg: T.faint, i: true }])
      }
      if (m.code != null && m.code !== "") {
        const rows = wrap(m.code, inner - 2, lim + 1)
        for (const r of rows.slice(0, lim)) out.push([{ t: "  " + r, fg: m.error ? T.error : T.bright, bg: T.code }, { t: " ".repeat(Math.max(0, inner - 2 - width(r))), bg: T.code }])
        if (rows.length > lim) out.push([{ t: "… press o to expand", fg: T.faint, i: true }])
      }
    })
    return out
  }

  kvLines(rows: [string, any, string?][]): Line[] {
    const out: Line[] = []
    const kw = 16
    for (const [k, v, color] of rows) {
      if (v == null || v === "" || (Array.isArray(v) && !v.length)) continue
      const s = typeof v === "string" ? v : typeof v === "number" ? v.toLocaleString() : JSON.stringify(v)
      wrap(s, this.w - 4 - kw, this.full ? Infinity : 4).forEach((p, i) =>
        out.push([{ t: padEnd(i ? "" : k, kw), fg: T.muted }, { t: p, fg: color ?? T.text }]),
      )
    }
    return out
  }
}

function pill(label: string, value: string, fg: string = T.text, bg: string = T.pill): Seg[] {
  return label ? [{ t: ` ${label} `, fg: T.muted, bg }, { t: `${value} `, fg, bg, b: true }] : [{ t: ` ${value} `, fg, bg, b: true }]
}

function tokenPill(u: Usage | undefined): Seg[] | null {
  if (!u) return null
  const inp = u.input + u.cacheRead + u.cacheWrite
  return pill("Tokens", `${inp.toLocaleString()} → ${u.output.toLocaleString()} (∑ ${(inp + u.output).toLocaleString()})`)
}

function toolInputMsg(sp: Span): Msg {
  let inp = sp.attrs.input
  if (typeof inp === "string") {
    try {
      inp = JSON.parse(inp)
    } catch {}
  }
  const cmd = inp && typeof inp === "object" ? (inp.command ?? inp.cmd ?? inp.CommandLine) : undefined
  if (cmd != null) return { role: "tool_call", name: `${sp.attrs.tool}${inp.description ? " · " + inp.description : ""}`, code: Array.isArray(cmd) ? cmd.join(" ") : String(cmd) }
  return { role: "tool_call", name: sp.attrs.tool, code: typeof inp === "string" ? inp : JSON.stringify(inp ?? {}, null, 2) }
}

/** The inputs a model call saw: the turn's prompt, or the tool results returned since the previous call. */
function generationInput(sp: Span): Msg[] {
  const parent = sp.parent
  if (!parent) return []
  const sibs = parent.children
  const i = sibs.indexOf(sp)
  const msgs: Msg[] = []
  for (let j = i - 1; j >= 0; j--) {
    const c = sibs[j]!
    if (c.kind === "llm") break
    if (c.kind === "tool") msgs.unshift({ role: "tool", name: c.attrs.tool, text: String(c.attrs.output ?? (c.open ? "(still running)" : "")), error: c.error })
    else if (c.kind === "event") msgs.unshift({ role: "user", name: c.name.split(" · ")[0], text: c.attrs.text })
  }
  const first = !sibs.slice(0, i).some((c) => c.kind === "llm")
  if (first && parent.attrs.prompt) msgs.unshift({ role: "user", text: parent.attrs.prompt })
  return msgs
}

function generationOutput(sp: Span): Msg[] {
  const msgs: Msg[] = []
  const th = (sp.attrs.thinking ?? []).filter(Boolean)
  if (th.length) msgs.push({ role: "reasoning", text: th.join("\n\n"), italic: true })
  const tx = (sp.attrs.text ?? []).filter(Boolean)
  if (tx.length) msgs.push({ role: "assistant", text: tx.join("\n\n") })
  const calls = (sp.parent?.children ?? []).filter((c) => c.kind === "tool" && c.attrs.llm === sp.id)
  for (const c of calls) msgs.push(toolInputMsg(c))
  for (const c of sp.children) if (c.kind === "server") msgs.push({ ...toolInputMsg(c), role: "tool_call", name: `${c.attrs.tool} (server-side)` })
  if (sp.attrs.error) msgs.push({ role: "error", text: String(sp.attrs.error), error: true })
  return msgs
}

function finalText(sp: Span): string | undefined {
  const llms = [...sp.walk()].filter((x) => x.kind === "llm" && x.turn() === sp.turn())
  for (let i = llms.length - 1; i >= 0; i--) {
    const t = (llms[i]!.attrs.text ?? []).filter(Boolean).join("\n\n")
    if (t) return t
  }
  return undefined
}

function jsonOf(sp: Span, full: boolean, now: number | null): string {
  const clipStr = (v: any): any => {
    if (typeof v === "string") return full || v.length <= 400 ? v : v.slice(0, 400) + `… (${v.length.toLocaleString()} chars)`
    if (Array.isArray(v)) return v.map(clipStr)
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipStr(x)]))
    return v
  }
  const o = {
    id: sp.id,
    type: TYPE[sp.kind]?.label ?? sp.kind,
    name: sp.name,
    startTime: sp.start != null ? new Date(sp.start * 1000).toISOString() : null,
    endTime: (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? sp.subtreeEnd() : sp.end) != null
      ? new Date((sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? sp.subtreeEnd()! : sp.end!) * 1000).toISOString() : null,
    latency: spanDuration(sp, now),
    level: sp.error ? "ERROR" : sp.open ? "RUNNING" : "DEFAULT",
    children: sp.children.length,
    attributes: clipStr(sp.attrs),
  }
  return JSON.stringify(o, null, 2)
}

export function detailLines(sp: Span, w: number, now: number | null, full = false, tab: DetailTab = "preview"): Line[] {
  const p = new Panel(w, full)
  const ty = TYPE[sp.kind]
  // header
  p.push([badge(sp.kind, false), { t: "  " }, { t: sp.name, fg: T.bright, b: true }])
  p.push([{ t: clock(sp.start), fg: T.muted }, { t: sp.id.length < 60 ? `   ${sp.id}` : "", fg: T.faint }])
  const dur = spanDuration(sp, now)
  const pills: Seg[][] = [pill("Latency", fmtDur(dur), T.bright)]
  if (sp.error) pills.push(pill("", "ERROR", T.error, T.errorBg))
  if (sp.open) pills.push(pill("", "RUNNING", T.warn, T.warnBg))
  if (sp.kind === "llm") {
    const tp = tokenPill(sp.attrs.usage)
    if (tp) pills.push(tp)
    pills.push(pill("", String(sp.attrs.model ?? "model"), ty?.fg ?? T.text))
    if (sp.attrs.cost) pills.push(pill("Cost", sp.attrs.cost))
    pills.push(pill("timing", sp.attrs.timing === "exact" ? "exact" : "inferred", sp.attrs.timing === "exact" ? T.ok : T.warn))
  } else if (sp.kind === "tool" || sp.kind === "server") {
    pills.push(pill("", String(sp.attrs.tool ?? "tool"), ty?.fg ?? T.text))
    const ec = sp.attrs.resultMeta?.exitCode
    if (ec != null) pills.push(pill("exit", String(ec), ec === 0 ? T.ok : T.error))
  } else if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const g = aggregate(sp)
    pills.push(pill("Generations", String(g.llm)), pill("Tools", String(g.tool)))
    if (g.agent) pills.push(pill("Agents", String(g.agent)))
    const inp = g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite
    pills.push(pill("Tokens", `${humanTokens(inp)} → ${humanTokens(g.tokens.output)}`))
    if (g.errors) pills.push(pill("Errors", String(g.errors), T.error))
  }
  p.pills(pills)
  p.blank()
  // tabs
  const tabSeg = (name: string, on: boolean): Seg[] =>
    on ? [{ t: ` ${name} `, fg: T.bright, bg: T.pill, b: true }] : [{ t: ` ${name} `, fg: T.faint }]
  p.push([...tabSeg("Preview", tab === "preview"), { t: " " }, ...tabSeg("JSON", tab === "json"), { t: "   v to switch", fg: T.ghost }])
  p.blank()

  if (tab === "json") {
    const rows = wrap(jsonOf(sp, full, now), w - 4, full ? Infinity : 400)
    p.card("Observation", rows.map((r) => [{ t: r, fg: r.trimStart().startsWith('"') && r.includes('":') ? T.text : T.muted }]))
    return p.lines
  }

  if (sp.kind === "llm") {
    p.card("Input", p.messages(generationInput(sp), 30))
    p.blank()
    p.card("Output", p.messages(generationOutput(sp), 60))
    p.blank()
    const u: Usage | undefined = sp.attrs.usage
    p.card("Metadata", p.kvLines([
      ["model", sp.attrs.model, ty?.fg],
      ["input tokens", u?.input], ["cache read", u?.cacheRead], ["cache write", u?.cacheWrite],
      ["output tokens", u?.output], ["reasoning", u?.reasoning || undefined],
      ["stop reason", sp.attrs.stopReason], ["thinking time", sp.attrs.thinkingMs ? fmtDur(sp.attrs.thinkingMs / 1000) : undefined],
      ["timing", sp.attrs.timing === "exact" ? "exact (request start recorded)" : "inferred from the previous event"],
      ["effort", sp.attrs.effort], ["query source", sp.attrs.querySource], ["advisor", sp.attrs.advisor],
      ["request id", sp.attrs.requestId], ["agent", sp.attrs.agentName], ["end", clock(sp.end)],
    ]))
  } else if (sp.kind === "tool" || sp.kind === "server") {
    p.card("Input", p.messages([toolInputMsg(sp)], 40))
    p.blank()
    const out = sp.attrs.output ?? (sp.open ? "(still running)" : "")
    p.card(sp.error ? "Output · error" : "Output", p.messages([{ role: "tool", name: sp.attrs.tool, code: String(out), error: sp.error }], 80), sp.error ? T.error : T.muted)
    p.blank()
    p.card("Metadata", p.kvLines([
      ["tool", sp.attrs.tool, ty?.fg], ["call id", sp.id.length < 80 ? sp.id : undefined],
      ...Object.entries(sp.attrs.resultMeta ?? {}).slice(0, 12).map(([k, v]) => [k, v] as [string, any]),
      ["error", typeof sp.attrs.error === "string" ? sp.attrs.error : undefined, T.error],
      ["duration", fmtDur(sp.duration) + "  (wall time, includes approval waits)"], ["end", clock(sp.end)],
    ]))
  } else if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    if (sp.attrs.prompt) {
      p.card("Input", p.messages([{ role: "user", text: sp.attrs.prompt }], 30))
      p.blank()
    }
    if (sp.kind !== "session") {
      const ft = finalText(sp)
      if (ft) {
        p.card("Output", p.messages([{ role: "assistant", text: ft }], 40))
        p.blank()
      }
    }
    const g = aggregate(sp)
    const m = sp.attrs.agentMeta ?? {}
    p.card("Metadata", p.kvLines([
      ["agent type", m.agentType ?? sp.attrs.agentType, T.agent], ["description", m.description], ["agent id", sp.attrs.agentId],
      ["fork", sp.attrs.fork ? "yes (inherits the parent's context)" : undefined],
      ["origin", sp.attrs.origin], ["reported", sp.attrs.reportedDurationMs != null ? fmtDur(sp.attrs.reportedDurationMs / 1000) + "  (agent's own timer)" : undefined],
      ["interrupted", sp.attrs.interrupted ? "yes" : undefined, T.warn],
      ["generations", `${g.llm}   Σ ${fmtDur(g.llmTime)}`], ["tool calls", `${g.tool}   Σ ${fmtDur(g.toolTime)}`],
      ["tokens out", g.tokens.output], ["tokens in", g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite],
      ["models", [...g.models].map(([k, n]) => `${k} ×${n}`).join(", ")],
      ["end", clock(sp.subtreeEnd())],
    ]))
    if (g.byTool.size) {
      p.blank()
      const top = [...g.byTool].sort((a, b) => b[1].total - a[1].total).slice(0, 10)
      p.card("Tools", top.map(([name, t]) => [
        { t: padEnd(name, 24), fg: T.tool }, { t: `×${t.n}`.padStart(6), fg: T.text },
        { t: fmtDur(t.total).padStart(9), fg: T.bright }, { t: t.err ? `   ${t.err} err` : "", fg: T.error },
      ]))
    }
  } else if (sp.kind === "hook") {
    const h = sp.attrs.hook
    const msgs: Msg[] = []
    if (h?.command) msgs.push({ role: "command", code: h.command })
    for (const k of ["stdout", "stderr", "content"]) if (h?.[k] && String(h[k]).trim() && String(h[k]).trim() !== "{}") msgs.push({ role: k, code: String(h[k]) })
    for (const i of sp.attrs.hooks ?? []) msgs.push({ role: fmtDur((i.durationMs ?? 0) / 1000), code: String(i.command ?? "") })
    p.card("Hook", p.messages(msgs, 20))
    p.blank()
    p.card("Metadata", p.kvLines([["event", h?.hookEvent], ["hook", h?.hookName], ["exit code", h?.exitCode]]))
  } else {
    p.card("Content", p.messages([{ role: sp.name.split(" · ")[0] ?? "event", text: sp.attrs.text ?? "" }], 60))
  }
  return p.lines
}

export { tildify }
