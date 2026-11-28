/** Observation panel header: type badge + name, time/id, metric pills, Preview/JSON tabs. */
import { fmtDur, humanTokens } from "../core/format"
import { aggregate, Span, spanDuration, type Usage } from "../core/span"
import type { Line, Seg } from "./lines"
import { width } from "./lines"
import { badge } from "./tree"
import { T, TYPE } from "./theme"

export type DetailTab = "preview" | "json"

function clock(ts: number | null | undefined): string {
  if (ts == null) return "—"
  const d = new Date(ts * 1000)
  const p = (n: number, w = 2) => String(n).padStart(w, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

function pill(label: string, value: string, fg: string = T.text, bg: string = T.pill): Seg[] {
  return label ? [{ t: ` ${label} `, fg: T.muted, bg }, { t: `${value} `, fg, bg, b: true }] : [{ t: ` ${value} `, fg, bg, b: true }]
}

export function detailHeader(sp: Span, w: number, now: number | null, tab: DetailTab): Line[] {
  const lines: Line[] = []
  const ty = TYPE[sp.kind]
  lines.push([badge(sp.kind, false), { t: "  " }, { t: sp.name, fg: T.bright, b: true }])
  lines.push([{ t: clock(sp.start), fg: T.muted }, { t: sp.id.length < 60 ? `   ${sp.id}` : "", fg: T.ghost }])
  const pills: Seg[][] = [pill("Latency", fmtDur(spanDuration(sp, now)), T.bright)]
  if (sp.error) pills.push(pill("", "ERROR", T.error, T.errorBg))
  if (sp.open) pills.push(pill("", "RUNNING", T.warn, T.warnBg))
  if (sp.kind === "llm") {
    const u: Usage | undefined = sp.attrs.usage
    if (u) {
      const inp = u.input + u.cacheRead + u.cacheWrite
      pills.push(pill("Tokens", `${inp.toLocaleString()} → ${u.output.toLocaleString()}`))
    }
    pills.push(pill("", String(sp.attrs.model ?? "model"), ty?.fg ?? T.text))
    if (sp.attrs.cost) pills.push(pill("Cost", sp.attrs.cost))
    if (sp.attrs.timing !== "exact") pills.push(pill("", "inferred timing", T.warn))
  } else if (sp.kind === "tool" || sp.kind === "server") {
    pills.push(pill("", String(sp.attrs.tool ?? "tool"), ty?.fg ?? T.text))
    const ec = sp.attrs.resultMeta?.exitCode
    if (ec != null) pills.push(pill("exit", String(ec), ec === 0 ? T.ok : T.error))
  } else if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const g = aggregate(sp)
    pills.push(pill("Generations", String(g.llm)), pill("Tools", String(g.tool)))
    if (g.agent) pills.push(pill("Agents", String(g.agent)))
    pills.push(pill("Tokens", `${humanTokens(g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite)} → ${humanTokens(g.tokens.output)}`))
    if (g.errors) pills.push(pill("Errors", String(g.errors), T.error))
  }
  // wrap pills
  let line: Seg[] = []
  let used = 0
  for (const p of pills) {
    const pw = p.reduce((a, s) => a + width(s.t), 0)
    if (used && used + pw + 1 > w) {
      lines.push(line)
      line = []
      used = 0
    }
    if (used) (line.push({ t: " " }), used++)
    line.push(...p)
    used += pw
  }
  if (line.length) lines.push(line)
  lines.push([])
  const tabSeg = (name: string, on: boolean): Seg => (on ? { t: ` ${name} `, fg: T.bright, bg: T.pill, b: true } : { t: ` ${name} `, fg: T.faint })
  lines.push([tabSeg("Preview", tab === "preview"), { t: " " }, tabSeg("JSON", tab === "json"), { t: "   v", fg: T.ghost }])
  return lines
}
