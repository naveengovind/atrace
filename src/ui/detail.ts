/** Observation panel header for the terminal app. */
import type { DetailSpec } from "../view/spec"
import type { Line, Seg } from "./lines"
import { width } from "./lines"
import { badge } from "./tree"
import { T, TYPE } from "./theme"

export type DetailTab = "preview" | "json"

function pill(label: string, value: string, fg: string = T.text, bg: string = T.pill): Seg[] {
  return label ? [{ t: ` ${label} `, fg: T.muted, bg }, { t: `${value} `, fg, bg, b: true }] : [{ t: ` ${value} `, fg, bg, b: true }]
}

const FACT_FG: Record<string, string> = { bad: T.error, warn: T.warn, good: T.ok, accent: TYPE.llm!.fg, muted: T.muted }

/** Detail header from the spec: kind badge + title, subtitle, facts as pills, Preview/JSON tabs. */
export function detailHeader(d: DetailSpec, w: number, tab: DetailTab): Line[] {
  const lines: Line[] = []
  lines.push([badge(d.span.kind, false), { t: "  " }, { t: d.title, fg: T.bright, b: true }])
  if (d.subtitle) lines.push([{ t: d.subtitle, fg: T.muted }])
  const pills: Seg[][] = d.facts.map((f) => pill(f.label, f.value, f.tone ? FACT_FG[f.tone] ?? T.text : T.bright))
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
