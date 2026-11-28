import { fmtDur, humanTokens } from "../core/format"
import { Span, spanDuration } from "../core/span"
import type { Line, Seg } from "./lines"
import { padEnd, padStart, width } from "./lines"
import { SHORT, T, TYPE } from "./theme"
import { flatten, isQuickHook, kidsOf, QUICK_HOOK_S } from "../view/tree"
import { buildRow } from "../view/rows"

export interface Row {
  sp: Span
  depth: number
}

export const SLOW_HOOK = QUICK_HOOK_S
const EIGHTHS = " ▏▎▍▌▋▊▉"

export interface TreeState {
  expanded: Set<string>
  showHooks: boolean
  zoom: Span
}

export type ViewMode = "tree" | "timeline"

export function visible(sp: Span, st: TreeState): boolean {
  return st.showHooks || !isQuickHook(sp)
}

/** Rows start at the zoom root (the trace itself by default); the shared tree model decides what's under each. */
export function buildRows(st: TreeState): Row[] {
  return flatten(st.zoom, st.expanded, { hooks: st.showHooks })
}

export function hasKids(sp: Span, st: TreeState) {
  return kidsOf(sp, { hooks: st.showHooks }).length > 0
}

export function axis(sp: Span, st: TreeState, maxTurn: number, now: number | null): [number, number] | null {
  const z = st.zoom
  if (sp === z || (z.kind === "session" && sp.kind === "session")) {
    const s = sp.subtreeStart(), e = sp.subtreeEnd()
    return s == null || e == null ? null : [s, Math.max(e, s + 0.001)]
  }
  if (z.kind === "session" && sp.kind === "turn") {
    const s = sp.subtreeStart()
    return s == null ? null : [s, s + Math.max(maxTurn, 0.001)]
  }
  const anchor = z.kind !== "session" ? z : sp.turn()
  if (!anchor) return null
  const s = anchor.subtreeStart()
  let e = anchor.subtreeEnd()
  if (s == null || e == null) return null
  if (now != null) for (const x of anchor.walk()) if (x.open) { e = Math.max(e, now); break }
  return [s, Math.max(e, s + 0.001)]
}

/** Bar for the timeline view, with the latency label placed right after the bar (or before it if no room). */
export function laneSegs(sp: Span, ax: [number, number] | null, w: number, now: number | null, laneBg: string, label?: string): Seg[] {
  if (!ax || sp.start == null || w <= 0) return [{ t: " ".repeat(Math.max(0, w)), bg: laneBg }]
  const [a0, a1] = ax
  const end = sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? (sp.subtreeEnd() ?? sp.start) : (sp.end ?? (sp.open ? (now ?? sp.start) : sp.start))
  const span = a1 - a0
  const fs = Math.max(0, ((sp.start - a0) / span) * w)
  const fe = Math.min(w, Math.max(fs, ((end - a0) / span) * w))
  const color = sp.error ? T.error : sp.open ? T.warn : TYPE[sp.kind]?.fg ?? T.text
  const cells: Seg[] = []
  const i0 = Math.min(w - 1, Math.floor(fs))
  let barLen = 0
  const bar: Seg[] = []
  if (fe - fs < 1) {
    bar.push({ t: "▍", fg: color, bg: laneBg })
    barLen = 1
  } else {
    const i1 = Math.floor(fe)
    bar.push({ t: "█".repeat(i1 - i0), fg: color, bg: laneBg })
    barLen = i1 - i0
    const frac = fe - i1
    if (frac > 0.125 && i1 < w) {
      bar.push({ t: EIGHTHS[Math.floor(frac * 8)]!, fg: color, bg: laneBg })
      barLen++
    }
  }
  const lab = label ? ` ${label}` : ""
  const after = i0 + barLen
  if (lab && after + width(lab) <= w) {
    cells.push({ t: " ".repeat(i0), bg: laneBg }, ...bar, { t: lab, fg: T.muted, bg: laneBg })
    cells.push({ t: " ".repeat(w - after - width(lab)), bg: laneBg })
  } else if (lab && i0 - width(lab) - 1 >= 0) {
    const pre = i0 - width(lab) - 1
    cells.push({ t: " ".repeat(pre), bg: laneBg }, { t: lab.trim() + " ", fg: T.muted, bg: laneBg }, { t: " ", bg: laneBg }, ...bar)
    cells.push({ t: " ".repeat(Math.max(0, w - after)), bg: laneBg })
  } else {
    cells.push({ t: " ".repeat(i0), bg: laneBg }, ...bar, { t: " ".repeat(Math.max(0, w - after)), bg: laneBg })
  }
  return cells
}

export function badge(kind: string, short = true): Seg {
  const ty = TYPE[kind] ?? TYPE.event!
  return { t: ` ${short ? padEnd(SHORT[kind] ?? kind, 5) : ty.label} `, fg: ty.fg, bg: ty.bg, b: true }
}

/** Display name for a row: the shared row spec's label and detail (same words as every other surface). */
export function displayName(sp: Span, st?: TreeState, now: number | null = null): { main: string; sub: string } {
  const r = buildRow(sp, { hooks: st?.showHooks ?? false, now })
  return { main: r.label, sub: r.detail ?? "" }
}

export interface RowOpts {
  selected: boolean
  match: boolean
  now: number | null
  maxTurn: number
  mode: ViewMode
  laneW: number // timeline only
}

/** One tree row, exactly `w` columns, drawn from the shared RowSpec (words, status, timing, counts). */
export function rowLine(r: Row, st: TreeState, w: number, o: RowOpts): Line {
  const { sp, depth } = r
  const spec = buildRow(sp, { hooks: st.showHooks, now: o.now })
  const bg = o.selected ? T.sel : undefined
  const caret = spec.kids ? (st.expanded.has(sp.id) ? "▾" : "▸") : " "
  const lead: Seg[] = [
    { t: o.selected ? "▎" : " ", fg: T.bright, bg },
    { t: "│ ".repeat(depth), fg: T.ghost, bg },
    { t: caret + " ", fg: T.muted, bg },
    badge(sp.kind),
    { t: " ", bg },
  ]
  const failed = spec.status?.kind === "failed"
  const running = spec.status?.kind === "running"
  const nameFg = failed ? T.error : o.selected ? T.bright : spec.style === "thinking" || spec.style === "quiet" ? T.muted : T.text
  const name: Seg[] = [{ t: spec.label, fg: nameFg, bg, b: spec.style === "turn" || spec.style === "session" || o.selected, u: o.match }]
  if (spec.tag) name.push({ t: ` ${spec.tag}`, fg: TYPE.agent!.fg, bg })
  if (spec.detail) name.push({ t: "  " + spec.detail, fg: o.selected ? T.text : T.muted, bg, u: o.match })
  if (spec.diff) name.push({ t: `  +${spec.diff.add}`, fg: T.ok, bg }, { t: ` −${spec.diff.del}`, fg: T.error, bg })
  if (failed) name.unshift({ t: spec.status!.text === "failed" ? "✕ " : `✕ ${spec.status!.text} `, fg: T.error, bg })
  if (running) name.unshift({ t: "◌ ", fg: T.warn, bg })

  const d = spec.dur
  const lat = spec.durText || "…"
  const leadW = lead.reduce((a, s) => a + width(s.t), 0)

  if (o.mode === "tree") {
    const tok = spec.tokens && (spec.tokens.in || spec.tokens.out) ? `${humanTokens(spec.tokens.in)}→${humanTokens(spec.tokens.out)}` : ""
    const right: Seg[] = [
      { t: padStart(tok, 12), fg: T.faint, bg },
      { t: padStart(lat, 8), fg: running ? T.warn : (d ?? 0) >= 30 ? T.warn : (d ?? 0) >= 5 ? T.text : T.muted, bg, b: (d ?? 0) >= 5 },
      { t: " ", bg },
    ]
    const nameW = Math.max(4, w - leadW - 21)
    return [...lead, ...fitSegs(name, nameW, bg), ...right]
  }
  // timeline: label column + lane
  const labelW = Math.max(10, w - o.laneW - 1)
  const nameW = Math.max(4, labelW - leadW)
  const laneBg = o.selected ? T.selLane : T.lane
  return [...lead, ...fitSegs(name, nameW, bg), { t: " ", bg }, ...laneSegs(sp, axis(sp, st, o.maxTurn, o.now), o.laneW, o.now, laneBg, lat)]
}

export function fitSegs(segs: Seg[], w: number, bg?: string): Seg[] {
  const out: Seg[] = []
  let used = 0
  for (const s of segs) {
    const sw = width(s.t)
    if (used + sw <= w) {
      out.push(s)
      used += sw
    } else {
      if (w - used > 0) out.push({ ...s, t: padEnd(s.t, w - used) })
      used = w
      break
    }
  }
  if (used < w) out.push({ t: " ".repeat(w - used), bg })
  return out
}

/** Time ticks for the timeline header. */
export function laneHeader(ax: [number, number] | null, w: number): Seg[] {
  if (!ax || w < 10) return [{ t: " ".repeat(Math.max(0, w)) }]
  const total = ax[1] - ax[0]
  const ticks = Math.max(2, Math.min(6, Math.floor(w / 14)))
  const cells = Array(w).fill(" ")
  const put = (pos: number, s: string) => {
    for (let i = 0; i < s.length && pos + i < w; i++) cells[pos + i] = s[i]
  }
  for (let k = 0; k <= ticks; k++) {
    const s = fmtDur((k / ticks) * total)
    const pos = Math.round((k / ticks) * (w - 1))
    put(k === ticks ? Math.max(0, w - s.length) : k === 0 ? 0 : Math.max(0, pos - Math.floor(s.length / 2)), s)
  }
  return [{ t: cells.join(""), fg: T.faint }]
}
