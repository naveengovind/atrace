import { fmtDur, humanTokens } from "../core/format"
import { Span, spanDuration } from "../core/span"
import type { Line, Seg } from "./lines"
import { padEnd, padStart, width } from "./lines"
import { KIND_COLOR, KIND_ICON, T } from "./theme"

export interface Row {
  sp: Span
  depth: number
}

export const SLOW_HOOK = 0.25
const EIGHTHS = " ▏▎▍▌▋▊▉"

export interface TreeState {
  expanded: Set<string>
  showHooks: boolean
  zoom: Span
}

export function visible(sp: Span, st: TreeState): boolean {
  if (sp.kind === "hook" && !st.showHooks) return sp.error || (sp.duration ?? 0) >= SLOW_HOOK
  return true
}

export function buildRows(st: TreeState): Row[] {
  const rows: Row[] = []
  const rec = (sp: Span, depth: number) => {
    if (!visible(sp, st)) return
    rows.push({ sp, depth })
    if (st.expanded.has(sp.id)) for (const c of sp.children) rec(c, depth + 1)
  }
  if (st.zoom.kind === "session") for (const c of st.zoom.children) rec(c, 0)
  else {
    st.expanded.add(st.zoom.id)
    rec(st.zoom, 0)
  }
  return rows
}

export function hasKids(sp: Span, st: TreeState) {
  return sp.children.some((c) => visible(c, st))
}

export function axis(sp: Span, st: TreeState, maxTurn: number, now: number | null): [number, number] | null {
  const z = st.zoom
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

export function laneSegs(sp: Span, ax: [number, number] | null, w: number, now: number | null, laneBg: string): Seg[] {
  if (!ax || sp.start == null || w <= 0) return [{ t: " ".repeat(Math.max(0, w)), bg: laneBg }]
  const [a0, a1] = ax
  const end = sp.kind === "turn" || sp.kind === "agent" ? (sp.subtreeEnd() ?? sp.start) : (sp.end ?? (sp.open ? (now ?? sp.start) : sp.start))
  const span = a1 - a0
  const fs = Math.max(0, ((sp.start - a0) / span) * w)
  const fe = Math.min(w, Math.max(fs, ((end - a0) / span) * w))
  const color = sp.error ? T.error : sp.open ? T.warn : KIND_COLOR[sp.kind] ?? T.text
  const i0 = Math.min(w - 1, Math.floor(fs))
  const segs: Seg[] = [{ t: " ".repeat(i0), bg: laneBg }]
  let used = i0
  if (fe - fs < 1) {
    segs.push({ t: sp.kind === "event" || sp.kind === "hook" ? "│" : "▌", fg: color, bg: laneBg })
    used++
  } else {
    const i1 = Math.floor(fe)
    segs.push({ t: "█".repeat(i1 - i0), fg: color, bg: laneBg })
    used = i1
    const frac = fe - i1
    if (frac > 0.125 && used < w) {
      segs.push({ t: EIGHTHS[Math.floor(frac * 8)]!, fg: color, bg: laneBg })
      used++
    }
  }
  if (sp.open && used < w) {
    segs.push({ t: "▸", fg: T.warn, bg: laneBg, b: true })
    used++
  }
  segs.push({ t: " ".repeat(Math.max(0, w - used)), bg: laneBg })
  return segs
}

/** Split "Bash · description" into the tool name and its argument summary. */
function splitLabel(name: string): [string, string] {
  const i = name.indexOf(" · ")
  return i < 0 ? [name, ""] : [name.slice(0, i), name.slice(i + 3)]
}

export interface Cols {
  name: number
  dur: number
  off: number
  lane: number
}

export function columns(total: number): Cols {
  const name = Math.max(28, Math.min(64, Math.floor(total * 0.42)))
  const dur = 7
  const off = 8
  const lane = Math.max(8, total - name - dur - off - 4)
  return { name, dur, off, lane }
}

export function rowLine(
  r: Row, st: TreeState, c: Cols, opts: { selected: boolean; match: boolean; now: number | null; maxTurn: number },
): Line {
  const { sp, depth } = r
  const isTurn = sp.kind === "turn"
  const bg = opts.selected ? T.sel : isTurn ? T.turnRow : undefined
  const laneBg = opts.selected ? T.selLane : T.lane
  const color = sp.error ? T.error : KIND_COLOR[sp.kind] ?? T.text
  const kids = hasKids(sp, st)
  const caret = kids ? (st.expanded.has(sp.id) ? "▾ " : "▸ ") : "  "
  const guide = depth > 0 ? "│ ".repeat(depth) : ""

  const name: Seg[] = [
    { t: " ", bg },
    { t: guide, fg: T.faint, bg },
    { t: caret, fg: T.muted, bg },
    { t: (KIND_ICON[sp.kind] ?? "•") + " ", fg: color, bg, b: isTurn },
  ]
  if (sp.kind === "llm") {
    const u = sp.attrs.usage
    const calls: string[] = sp.attrs.calls ?? []
    name.push({ t: String(sp.attrs.model ?? sp.name).split("/").pop()!.replace(/^claude-/, ""), fg: T.llm, bg, b: opts.selected })
    name.push({ t: `  ${humanTokens(u?.output ?? 0)} out`, fg: T.muted, bg })
    if (calls.length) name.push({ t: `  → ${calls.slice(0, 3).join(", ")}${calls.length > 3 ? "…" : ""}`, fg: T.tool, bg })
    else name.push({ t: "  → reply", fg: T.muted, bg })
  } else if (sp.kind === "tool" || sp.kind === "server") {
    const [tool, arg] = splitLabel(sp.name)
    name.push({ t: tool, fg: color, bg, b: true })
    if (arg) name.push({ t: "  " + arg, fg: opts.selected ? T.bright : T.text, bg })
  } else if (isTurn) {
    const m = sp.name.match(/^(Turn \d+) · (.*)$/s)
    if (m) {
      name.push({ t: m[1]!, fg: T.turn, bg, b: true })
      name.push({ t: "  " + m[2]!, fg: T.bright, bg, b: true })
    } else name.push({ t: sp.name, fg: T.bright, bg, b: true })
  } else if (sp.kind === "agent") {
    name.push({ t: sp.name, fg: T.agent, bg, b: true })
  } else {
    name.push({ t: sp.name, fg: sp.kind === "event" ? T.muted : color, bg })
  }
  if (opts.match) for (const s of name.slice(4)) s.u = true

  // fit the name column
  const nameLine: Seg[] = []
  let used = 0
  for (const s of name) {
    const sw = width(s.t)
    if (used + sw <= c.name) {
      nameLine.push(s)
      used += sw
    } else {
      const room = c.name - used
      if (room > 0) nameLine.push({ ...s, t: padEnd(s.t, room) })
      used = c.name
      break
    }
  }
  if (used < c.name) nameLine.push({ t: " ".repeat(c.name - used), bg })

  const d = spanDuration(sp, opts.now)
  const durColor = sp.open ? T.warn : (d ?? 0) >= 30 ? T.warn : (d ?? 0) >= 5 ? T.bright : T.muted
  const ax = axis(sp, st, opts.maxTurn, opts.now)
  let off = ""
  if (isTurn) off = sp.start ? new Date(sp.start * 1000).toTimeString().slice(0, 8) : ""
  else if (ax && sp.start != null) off = "+" + fmtDur(sp.start - ax[0])

  return [
    ...nameLine,
    { t: " ", bg },
    { t: padStart(fmtDur(d), c.dur), fg: durColor, bg, b: (d ?? 0) >= 5 || sp.open },
    { t: " ", bg },
    { t: padStart(off, c.off), fg: T.faint, bg },
    { t: "  ", bg },
    ...laneSegs(sp, ax, c.lane, opts.now, laneBg),
    { t: " ", bg },
  ]
}

/** Lane header with time ticks for the axis of the selected row. */
export function laneHeader(ax: [number, number] | null, w: number, label: string): Seg[] {
  if (!ax) return [{ t: padEnd(label, w), fg: T.muted }]
  const total = ax[1] - ax[0]
  const ticks = Math.max(2, Math.min(6, Math.floor(w / 14)))
  const cells = Array(w).fill(" ")
  const put = (pos: number, s: string) => {
    for (let i = 0; i < s.length && pos + i < w; i++) cells[pos + i] = s[i]
  }
  for (let k = 0; k <= ticks; k++) {
    const pos = Math.round((k / ticks) * (w - 1))
    const s = fmtDur((k / ticks) * total)
    put(k === ticks ? Math.max(0, w - s.length) : k === 0 ? 0 : Math.max(0, pos - Math.floor(s.length / 2)), s)
  }
  return [{ t: cells.join(""), fg: T.muted }]
}
