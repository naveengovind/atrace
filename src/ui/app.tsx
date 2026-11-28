import { createCliRenderer, type KeyEvent, type MouseEvent } from "@opentui/core"
import { createRoot, useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react"
import { useEffect, useMemo, useRef, useState } from "react"
import { ADAPTERS, adapterFor } from "../adapters"
import { fmtDur, humanTokens, oneLine, tildify } from "../core/format"
import type { AgentId, SessionHandle, SessionRef } from "../core/session"
import { aggregate, Span } from "../core/span"
import { detailLines } from "./detail"
import { fit, LineView, padEnd, padStart, type Line, type Seg } from "./lines"
import { axis, buildRows, columns, hasKids, laneHeader, rowLine, type TreeState } from "./tree"
import { KIND_COLOR, T } from "./theme"

const LIVE_WINDOW = 120

function ago(ts: number): string {
  const d = Date.now() / 1000 - ts
  if (d < 60) return "now"
  if (d < 3600) return `${Math.floor(d / 60)}m ago`
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`
  if (d < 86400 * 30) return `${Math.floor(d / 86400)}d ago`
  return new Date(ts * 1000).toISOString().slice(0, 10)
}

function size(n: number) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${n}b`
}

const agentColor = (id: AgentId) => ADAPTERS.find((a) => a.id === id)?.color ?? T.accent
const agentLabel = (id: AgentId) => ADAPTERS.find((a) => a.id === id)?.label ?? id

function badge(text: string, bg: string): Seg[] {
  return [{ t: ` ${text} `, fg: T.bg, bg, b: true }]
}

function keyHints(pairs: [string, string][]): Line {
  const l: Line = [{ t: " " }]
  for (const [k, v] of pairs) l.push({ t: k, fg: T.accent, b: true }, { t: ` ${v}   `, fg: T.muted })
  return l
}

function Screen({ lines, w, onMouseDown, onMouseScroll }: {
  lines: Line[]; w: number; onMouseDown?: (e: MouseEvent) => void; onMouseScroll?: (e: MouseEvent) => void
}) {
  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={T.bg} onMouseDown={onMouseDown} onMouseScroll={onMouseScroll}>
      {lines.map((l, i) => (
        <LineView key={i} line={fit(l, w, T.bg)} />
      ))}
    </box>
  )
}

// ====================================================================== picker

function Picker({ sessions, scanning, errors, onOpen, onQuit, state }: {
  sessions: SessionRef[]; scanning: string[]; errors: string[]; onOpen: (r: SessionRef) => void; onQuit: () => void
  state: { cursor: number; filter: string; agent: AgentId | null }
}) {
  const { width: W, height: H } = useTerminalDimensions()
  const [cursor, setCursor] = useState(state.cursor)
  const [filter, setFilter] = useState(state.filter)
  const [typing, setTyping] = useState(false)
  const [agent, setAgent] = useState<AgentId | null>(state.agent)
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 15000)
    return () => clearInterval(t)
  }, [])

  const counts = useMemo(() => {
    const m = new Map<AgentId, number>()
    for (const s of sessions) m.set(s.agent, (m.get(s.agent) ?? 0) + 1)
    return m
  }, [sessions])
  const tabs: (AgentId | null)[] = [null, ...ADAPTERS.map((a) => a.id).filter((id) => counts.get(id))]
  const q = filter.toLowerCase()
  const shown = sessions.filter((s) => (!agent || s.agent === agent) && (!q || `${s.title} ${s.cwd} ${s.id} ${s.agent}`.toLowerCase().includes(q)))
  const cur = Math.min(cursor, Math.max(0, shown.length - 1))
  const listH = Math.max(1, H - 6)
  const top = Math.max(0, Math.min(cur - Math.floor(listH / 2), shown.length - listH))

  // persist across screen switches
  state.cursor = cur
  state.filter = filter
  state.agent = agent

  useKeyboard((k: KeyEvent) => {
    if (typing) {
      if (k.name === "return" || k.name === "escape" || k.name === "down" || k.name === "up") {
        setTyping(false)
        if (k.name === "escape") setFilter("")
        return
      }
      if (k.name === "backspace") setFilter((f) => f.slice(0, -1))
      else if (k.sequence && k.sequence.length === 1 && k.sequence >= " " && !k.ctrl && !k.meta) setFilter((f) => f + k.sequence)
      setCursor(0)
      return
    }
    const n = shown.length
    switch (k.name) {
      case "q":
        return onQuit()
      case "escape":
        if (filter) setFilter("")
        return
      case "down":
      case "j":
        return setCursor(Math.min(n - 1, cur + 1))
      case "up":
      case "k":
        return setCursor(Math.max(0, cur - 1))
      case "pagedown":
        return setCursor(Math.min(n - 1, cur + listH))
      case "pageup":
        return setCursor(Math.max(0, cur - listH))
      case "home":
        return setCursor(0)
      case "end":
        return setCursor(n - 1)
      case "return":
        if (shown[cur]) onOpen(shown[cur]!)
        return
      case "tab":
      case "right":
      case "left": {
        const i = tabs.indexOf(agent)
        const d = k.name === "left" || k.shift ? -1 : 1
        setAgent(tabs[(i + d + tabs.length) % tabs.length] ?? null)
        return setCursor(0)
      }
    }
    if (k.sequence === "/") setTyping(true)
    else if (k.sequence === "g") setCursor(0)
    else if (k.sequence === "G") setCursor(n - 1)
    else if (k.sequence && /^[0-9]$/.test(k.sequence)) {
      setAgent(tabs[Number(k.sequence)] ?? null)
      setCursor(0)
    }
  })

  const lines: Line[] = []
  // header
  const right = scanning.length ? `scanning ${scanning.join(", ")}…  ` : `${sessions.length} sessions  `
  const left: Line = [...badge("◆ atrace", T.accent), { t: "  agent session traces", fg: T.muted }]
  const lw = left.reduce((a, s) => a + Bun.stringWidth(s.t), 0)
  lines.push([...left, { t: padStart(right, Math.max(0, W - lw)), fg: scanning.length ? T.warn : T.muted }])
  // tabs
  const tabLine: Line = [{ t: " " }]
  tabs.forEach((id, i) => {
    const label = id ? agentLabel(id) : "All"
    const n = id ? counts.get(id) ?? 0 : sessions.length
    const sel = id === agent
    const color = id ? agentColor(id) : T.accent
    tabLine.push(
      sel ? { t: ` ${i} ${label} ${n} `, fg: T.bg, bg: color, b: true } : { t: ` ${i} `, fg: T.faint },
      ...(sel ? [] : [{ t: label, fg: color }, { t: ` ${n} `, fg: T.muted }] as Seg[]),
      { t: " " },
    )
  })
  lines.push(tabLine)
  // search
  lines.push([
    { t: " ⌕ ", fg: typing ? T.accent : T.muted },
    filter || typing
      ? { t: filter + (typing ? "▏" : ""), fg: T.bright }
      : { t: "press / to filter by title, project or id", fg: T.faint },
    { t: shown.length !== sessions.length ? `   ${shown.length} match` : "", fg: T.muted },
  ])
  // column header
  const titleW = Math.max(20, W - 2 - 2 - 13 - 28 - 9 - 7 - 4)
  lines.push([
    { t: "    " + padEnd("agent", 13) + padEnd("title", titleW) + " " + padEnd("project", 28) + padStart("updated", 9) + padStart("size", 7), fg: T.faint },
  ])
  const now = Date.now() / 1000
  for (let i = top; i < Math.min(shown.length, top + listH); i++) {
    const s = shown[i]!
    const sel = i === cur
    const bg = sel ? T.sel : undefined
    const live = now - s.updated < LIVE_WINDOW
    lines.push([
      { t: sel ? " ▌" : "  ", fg: T.accent, bg },
      { t: live ? "● " : "  ", fg: T.live, bg },
      { t: padEnd(agentLabel(s.agent), 13), fg: agentColor(s.agent), bg, b: sel },
      { t: padEnd(oneLine(s.title, 300), titleW), fg: sel ? T.bright : T.text, bg, b: sel },
      { t: " ", bg },
      { t: padEnd(tildify(s.cwd), 28), fg: T.muted, bg },
      { t: padStart(ago(s.updated), 9), fg: live ? T.live : T.muted, bg },
      { t: padStart(s.size ? size(s.size) : "", 7), fg: T.faint, bg },
      { t: " ".repeat(W), bg },
    ])
  }
  if (!shown.length)
    lines.push([{ t: scanning.length ? "   looking for sessions…" : "   no sessions match", fg: T.muted }])
  while (lines.length < H - 1) lines.push([])
  const errs = errors.length ? [{ t: `  ⚠ ${errors.join("; ")}`, fg: T.error }] : []
  lines.push([...keyHints([["↑↓", "move"], ["enter", "open"], ["/", "filter"], ["tab 0-9", "agent"], ["q", "quit"]]), ...errs])

  const onMouseDown = (e: MouseEvent) => {
    const row = e.y - 4 + top
    if (e.y >= 4 && row < shown.length) {
      if (row === cur && shown[row]) onOpen(shown[row]!)
      else setCursor(row)
    }
  }
  const onMouseScroll = (e: MouseEvent) => {
    const d = e.scroll?.direction === "up" ? -3 : e.scroll?.direction === "down" ? 3 : 0
    setCursor(Math.max(0, Math.min(shown.length - 1, cur + d)))
  }
  return <Screen lines={lines.slice(0, H)} w={W} onMouseDown={onMouseDown} onMouseScroll={onMouseScroll} />
}

// ====================================================================== trace

function Trace({ handle, follow: follow0, onBack }: { handle: SessionHandle; follow: boolean; onBack: () => void }) {
  const { width: W, height: H } = useTerminalDimensions()
  const [version, setVersion] = useState(0)
  const expanded = useRef(new Set<string>()).current
  const [cursor, setCursor] = useState(0)
  const [zoomIds, setZoomIds] = useState<string[]>([])
  const [showHooks, setShowHooks] = useState(false)
  const [follow, setFollow] = useState(follow0)
  const [focus, setFocus] = useState<"tree" | "detail">("tree")
  const [detailTop, setDetailTop] = useState(0)
  const [maxed, setMaxed] = useState(false)
  const [stats, setStats] = useState(false)
  const [statsTop, setStatsTop] = useState(0)
  const [typing, setTyping] = useState(false)
  const [query, setQuery] = useState("")
  const [matches, setMatches] = useState<Set<string>>(new Set())
  const [flash, setFlash] = useState("")
  const lastWrite = useRef(handle.lastWrite())
  const topRef = useRef(0)
  const initialized = useRef(false)

  const root = handle.root
  // span objects are replaced when a session is rebuilt, so UI state holds ids and re-resolves them
  const byId = useMemo(() => {
    const m = new Map<string, Span>()
    for (const sp of root.walk()) m.set(sp.id, sp)
    return m
  }, [version, root])
  const zoomStack = zoomIds.map((id) => byId.get(id)).filter((x): x is Span => !!x)
  const zoom = zoomStack[zoomStack.length - 1] ?? root
  const setZoomStack = (spans: Span[]) => setZoomIds(spans.map((x) => x.id))
  const st: TreeState = { expanded, showHooks, zoom }

  if (!initialized.current) {
    initialized.current = true
    const turns = root.children.filter((c) => c.kind === "turn")
    const last = turns[turns.length - 1]
    if (last) expanded.add(last.id)
  }

  const rows = useMemo(() => buildRows(st), [version, zoom, showHooks, expanded.size, root])
  const liveNow = Date.now() / 1000 - lastWrite.current < LIVE_WINDOW
  const now = liveNow ? Date.now() / 1000 : null
  const maxTurn = useMemo(() => {
    let m = 0.001
    for (const c of root.children) {
      if (c.kind !== "turn") continue
      const s0 = c.subtreeStart(), e0 = c.subtreeEnd()
      if (s0 != null && e0 != null) m = Math.max(m, e0 - s0)
    }
    return m
  }, [version, root])

  // initial cursor: last turn (or end in follow mode)
  useEffect(() => {
    const turns = rows.map((r, i) => [r, i] as const).filter(([r]) => r.sp.kind === "turn")
    setCursor(follow ? rows.length - 1 : (turns[turns.length - 1]?.[1] ?? 0))
  }, [])

  // live polling
  useEffect(() => {
    const t = setInterval(() => {
      const lw = handle.lastWrite()
      if (lw !== lastWrite.current) {
        lastWrite.current = lw
        if (handle.poll()) {
          setVersion((v) => v + 1)
          if (follow) {
            const turns = handle.root.children.filter((c) => c.kind === "turn")
            const last = turns[turns.length - 1]
            if (last) expanded.add(last.id)
            setCursor(1e9)
          }
          return
        }
      }
      if (Date.now() / 1000 - lastWrite.current < LIVE_WINDOW) setVersion((v) => v + 1)
    }, 1000)
    return () => clearInterval(t)
  }, [handle, follow])

  // when the rows change underneath (live update / rebuild) but the user didn't move, stay on the same span
  const selId = useRef<string | null>(null)
  const prevRows = useRef(rows)
  const prevCursor = useRef(cursor)
  let cur = Math.max(0, Math.min(cursor, rows.length - 1))
  if (rows !== prevRows.current && cursor === prevCursor.current && cursor < 1e9 && selId.current && rows[cur]?.sp.id !== selId.current) {
    const i = rows.findIndex((r) => r.sp.id === selId.current)
    if (i >= 0) {
      cur = i
      setCursor(i)
    }
  }
  prevRows.current = rows
  prevCursor.current = cursor
  selId.current = rows[cur]?.sp.id ?? null
  const sel = rows[cur]?.sp
  useEffect(() => setDetailTop(0), [sel?.id])
  useEffect(() => {
    if (!flash) return
    const t = setTimeout(() => setFlash(""), 2500)
    return () => clearTimeout(t)
  }, [flash])

  // ---------------- layout
  const meta = handle.meta()
  const headerH = 2 + (meta.notes?.length ? 1 : 0)
  const footerH = 1
  const bodyH = Math.max(4, H - headerH - footerH)
  const wide = W >= 140
  const detailW = maxed ? W : wide ? Math.max(48, Math.min(96, Math.floor(W * 0.36))) : W
  const treeW = maxed ? 0 : wide ? W - detailW - 1 : W
  const treeH = maxed ? 0 : wide ? bodyH : Math.max(3, Math.floor(bodyH * 0.58))
  const detailH = maxed ? bodyH : wide ? bodyH : bodyH - treeH - 1
  const listH = Math.max(1, treeH - 1)

  let top = topRef.current
  if (cur < top) top = cur
  if (cur >= top + listH) top = cur - listH + 1
  top = Math.max(0, Math.min(top, Math.max(0, rows.length - listH)))
  topRef.current = top

  const detail = useMemo(
    () => (sel ? detailLines(sel, Math.max(20, detailW - 3), now, maxed) : [[{ t: "no spans yet", fg: T.muted }]]),
    [sel?.id, version, detailW, maxed, root],
  )
  const dTop = Math.max(0, Math.min(detailTop, detail.length - (detailH - 1)))

  // ---------------- actions
  const move = (to: number) => setCursor(Math.max(0, Math.min(rows.length - 1, to)))
  const bump = () => setVersion((v) => v + 1)
  const toggle = (sp: Span | undefined, open?: boolean) => {
    if (!sp || !hasKids(sp, st)) return
    const isOpen = expanded.has(sp.id)
    if (open === undefined ? isOpen : !open) expanded.delete(sp.id)
    else expanded.add(sp.id)
    bump()
  }
  const runSearch = (q: string) => {
    const ql = q.toLowerCase()
    const hits = new Set<string>()
    if (ql) {
      for (const sp of zoom.walk()) {
        if (sp.kind === "session") continue
        const hay = [sp.name, sp.attrs.prompt, sp.attrs.output, sp.attrs.text, sp.attrs.thinking, sp.attrs.input]
          .map((v) => (v == null ? "" : typeof v === "string" ? v : JSON.stringify(v)))
          .join("\n").toLowerCase()
        if (hay.includes(ql)) {
          hits.add(sp.id)
          for (const a of sp.ancestors()) expanded.add(a.id)
        }
      }
    }
    setMatches(hits)
    setFlash(ql ? (hits.size ? `${hits.size} matches · n/N to cycle` : "no matches") : "")
    bump()
    if (hits.size) {
      const all = buildRows(st)
      const i = all.findIndex((r, j) => j > cur && hits.has(r.sp.id))
      const first = i >= 0 ? i : all.findIndex((r) => hits.has(r.sp.id))
      if (first >= 0) setCursor(first)
    }
  }
  const jumpMatch = (dir: 1 | -1) => {
    const idx = rows.map((r, i) => (matches.has(r.sp.id) ? i : -1)).filter((i) => i >= 0)
    if (!idx.length) return
    const next = dir > 0 ? (idx.find((i) => i > cur) ?? idx[0]!) : ([...idx].reverse().find((i) => i < cur) ?? idx[idx.length - 1]!)
    move(next)
  }

  useKeyboard((k: KeyEvent) => {
    const s = k.sequence
    if (typing) {
      if (k.name === "return") {
        setTyping(false)
        runSearch(query)
      } else if (k.name === "escape") setTyping(false)
      else if (k.name === "backspace") setQuery((q) => q.slice(0, -1))
      else if (s && s.length === 1 && s >= " " && !k.ctrl && !k.meta) setQuery((q) => q + s)
      return
    }
    if (stats) {
      if (k.name === "escape" || s === "s" || s === "q") setStats(false)
      else if (k.name === "down" || s === "j") setStatsTop((t) => t + 1)
      else if (k.name === "up" || s === "k") setStatsTop((t) => Math.max(0, t - 1))
      return
    }
    if (focus === "detail" || maxed) {
      const page = Math.max(1, detailH - 3)
      if (k.name === "down" || s === "j") return setDetailTop(dTop + 1)
      if (k.name === "up" || s === "k") return setDetailTop(Math.max(0, dTop - 1))
      if (k.name === "pagedown" || s === " " || (k.ctrl && k.name === "d")) return setDetailTop(dTop + page)
      if (k.name === "pageup" || (k.ctrl && k.name === "u")) return setDetailTop(Math.max(0, dTop - page))
      if (s === "g" || k.name === "home") return setDetailTop(0)
      if (s === "G" || k.name === "end") return setDetailTop(detail.length)
      if (k.name === "tab" || k.name === "escape" || s === "o" || s === "q" || k.name === "left" || s === "h") {
        setMaxed(false)
        setFocus("tree")
        return
      }
      return
    }
    switch (k.name) {
      case "down":
        return move(cur + 1)
      case "up":
        return move(cur - 1)
      case "pagedown":
        return move(cur + listH - 1)
      case "pageup":
        return move(cur - listH + 1)
      case "home":
        return move(0)
      case "end":
        return move(rows.length - 1)
      case "return":
        return toggle(sel)
      case "tab":
        return setFocus("detail")
      case "escape":
        if (matches.size) {
          setMatches(new Set())
          setQuery("")
          return
        }
        if (zoomStack.length) return setZoomStack(zoomStack.slice(0, -1))
        return onBack()
      case "right":
        if (sel && hasKids(sel, st) && !expanded.has(sel.id)) return toggle(sel, true)
        return move(cur + 1)
      case "left": {
        if (sel && expanded.has(sel.id) && hasKids(sel, st)) return toggle(sel, false)
        const p = sel?.parent
        if (p && p !== zoom && p.kind !== "session") {
          const i = rows.findIndex((r) => r.sp === p)
          if (i >= 0) move(i)
        }
        return
      }
    }
    if (k.ctrl && k.name === "d") return move(cur + Math.floor(listH / 2))
    if (k.ctrl && k.name === "u") return move(cur - Math.floor(listH / 2))
    switch (s) {
      case "j":
        return move(cur + 1)
      case "k":
        return move(cur - 1)
      case "g":
        return move(0)
      case "G":
        return move(rows.length - 1)
      case " ":
        return toggle(sel)
      case "l":
        if (sel && hasKids(sel, st) && !expanded.has(sel.id)) return toggle(sel, true)
        return move(cur + 1)
      case "h": {
        if (sel && expanded.has(sel.id) && hasKids(sel, st)) return toggle(sel, false)
        const p = sel?.parent
        if (p && p !== zoom && p.kind !== "session") {
          const i = rows.findIndex((r) => r.sp === p)
          if (i >= 0) move(i)
        }
        return
      }
      case "q":
        if (zoomStack.length) return setZoomStack(zoomStack.slice(0, -1))
        return onBack()
      case "e": {
        const base = (sel && sel.turn()) ?? zoom
        for (const x of base.walk()) if (x.children.length) expanded.add(x.id)
        return bump()
      }
      case "E":
        for (const x of zoom.walk()) if (x.children.length) expanded.add(x.id)
        return bump()
      case "c": {
        const t = sel?.turn()
        expanded.clear()
        bump()
        if (t) setTimeout(() => setCursor(buildRows({ ...st }).findIndex((r) => r.sp === t)), 0)
        return
      }
      case "z":
        if (sel && sel.children.length && sel !== zoom) {
          setZoomStack([...zoomStack, sel])
          setCursor(0)
        }
        return
      case "x":
        if (zoomStack.length) setZoomStack(zoomStack.slice(0, -1))
        return
      case "/":
        setQuery("")
        return setTyping(true)
      case "n":
        return jumpMatch(1)
      case "N":
        return jumpMatch(-1)
      case "o":
        return setMaxed(true)
      case "s":
        setStatsTop(0)
        return setStats(true)
      case "f":
        setFollow(!follow)
        setFlash(follow ? "follow off" : "follow on · tracking the newest span")
        if (!follow) move(rows.length - 1)
        return
      case "H":
        setShowHooks(!showHooks)
        return setFlash(showHooks ? "hooks: only slow (≥250ms) or failed" : "hooks: all")
    }
  })

  // ---------------- compose
  const lines: Line[] = []
  const g = aggregate(zoom)
  const agentId = handle.ref.agent
  const head: Line = [...badge(agentLabel(agentId), agentColor(agentId)), { t: "  " }, { t: meta.title, fg: T.bright, b: true }]
  const chips: Line = []
  if (liveNow) chips.push({ t: " ● LIVE ", fg: T.bg, bg: T.live, b: true }, { t: " " })
  if (follow) chips.push({ t: " FOLLOW ", fg: T.bg, bg: T.warn, b: true }, { t: " " })
  if (zoomStack.length) chips.push({ t: ` ZOOM ${oneLine(zoom.name, 30)} `, fg: T.bg, bg: T.agent, b: true }, { t: " " })
  const chipsW = chips.reduce((a, s) => a + Bun.stringWidth(s.t), 0)
  lines.push([...fit(head, Math.max(10, W - chipsW), T.bg), ...chips])
  const turns = root.children.filter((c) => c.kind === "turn").length
  const metaParts: Seg[] = []
  const sep = { t: "  ·  ", fg: T.faint }
  const addMeta = (t: string | undefined, fg = T.muted) => {
    if (!t) return
    if (metaParts.length) metaParts.push(sep)
    metaParts.push({ t, fg })
  }
  addMeta(tildify(meta.cwd))
  addMeta(meta.branch ? ` ${meta.branch}` : undefined)
  addMeta(meta.model, T.llm)
  addMeta(meta.version)
  addMeta(`${turns} turns`, T.turn)
  addMeta(`${g.llm} llm · Σ${fmtDur(g.llmTime)}`, T.llm)
  addMeta(`${g.tool} tools · Σ${fmtDur(g.toolTime)}`, T.tool)
  if (g.agent) addMeta(`${g.agent} subagents`, T.agent)
  addMeta(`${humanTokens(g.tokens.output)} out tok`)
  if (g.errors) addMeta(`${g.errors} errors`, T.error)
  lines.push([{ t: " " }, ...metaParts])
  if (meta.notes?.length) lines.push([{ t: " ⚠ ", fg: T.warn }, { t: meta.notes.join("   ·   "), fg: T.warn }])

  const body: Line[] = []
  if (stats) {
    body.push(...statsLines(zoom, W).slice(statsTop))
    while (body.length < bodyH) body.push([])
  } else {
    // tree panel
    const tree: Line[] = []
    if (!maxed) {
      const cols = columns(treeW)
      const ax = sel ? axis(sel, st, maxTurn, now) : null
      const axisLabel = sel?.kind === "turn" && zoom.kind === "session" ? "turns scaled to the longest" : ""
      tree.push([
        { t: padEnd(" span", cols.name), fg: T.faint },
        { t: " " + padStart("dur", cols.dur) + " " + padStart("start", cols.off) + "  ", fg: T.faint },
        ...laneHeader(axisLabel ? null : ax, cols.lane, axisLabel),
      ])
      for (let i = top; i < Math.min(rows.length, top + listH); i++)
        tree.push(rowLine(rows[i]!, st, cols, { selected: i === cur, match: matches.has(rows[i]!.sp.id), now, maxTurn }))
      if (!rows.length) tree.push([{ t: "  no spans", fg: T.muted }])
      while (tree.length < treeH) tree.push([])
    }
    // detail panel
    const det: Line[] = []
    const focusColor = focus === "detail" || maxed ? T.borderFocus : T.border
    const scrollInfo = detail.length > detailH - 1 ? ` ${dTop + 1}-${Math.min(detail.length, dTop + detailH - 1)}/${detail.length} ` : ""
    det.push([
      { t: maxed ? "─ detail (o/esc to close) " : wide ? " detail " : "─ detail ", fg: focusColor, b: focus === "detail" },
      { t: "─".repeat(Math.max(0, detailW - 24 - scrollInfo.length)), fg: T.border },
      { t: scrollInfo, fg: T.muted },
    ])
    for (const l of detail.slice(dTop, dTop + detailH - 1)) det.push([{ t: " " }, ...l])
    while (det.length < detailH) det.push([])

    if (maxed) body.push(...det)
    else if (wide) {
      for (let i = 0; i < bodyH; i++)
        body.push([...fit(tree[i] ?? [], treeW, T.bg), { t: "│", fg: focus === "detail" ? T.borderFocus : T.border }, ...(det[i] ?? [])])
    } else {
      body.push(...tree.slice(0, treeH))
      body.push(...det)
    }
  }
  lines.push(...body.slice(0, bodyH))

  if (typing) lines.push([{ t: " / ", fg: T.bg, bg: T.accent, b: true }, { t: " " + query + "▏", fg: T.bright }, { t: "   enter search · esc cancel", fg: T.muted }])
  else if (flash) lines.push([{ t: " " + flash, fg: T.accent }])
  else if (stats) lines.push(keyHints([["j/k", "scroll"], ["esc", "close"]]))
  else if (focus === "detail" || maxed) lines.push(keyHints([["j/k", "scroll"], ["space", "page"], ["g/G", "top/end"], ["tab/esc", "back to tree"]]))
  else
    lines.push(keyHints([["↑↓", "move"], ["⏎", "fold"], ["e", "expand"], ["c", "collapse"], ["z/x", "zoom"], ["/", "search"], ["tab", "detail"], ["o", "expand detail"], ["s", "stats"], ["f", "follow"], ["H", "hooks"], ["esc", "back"]]))

  const bodyY = headerH
  const onMouseDown = (e: MouseEvent) => {
    if (stats || maxed) return
    const y = e.y - bodyY - 1
    if (e.x < treeW || !wide) {
      if (y >= 0 && y < listH && e.y - bodyY < treeH) {
        const i = top + y
        if (i < rows.length) {
          setFocus("tree")
          if (i === cur) toggle(rows[i]!.sp)
          else setCursor(i)
        }
      } else if (!wide && e.y - bodyY >= treeH) setFocus("detail")
    } else setFocus("detail")
  }
  const onMouseScroll = (e: MouseEvent) => {
    const d = e.scroll?.direction === "up" ? -3 : e.scroll?.direction === "down" ? 3 : 0
    if (stats) return setStatsTop((t) => Math.max(0, t + d))
    const inDetail = maxed || (wide ? e.x > treeW : e.y - bodyY >= treeH)
    if (inDetail) setDetailTop(Math.max(0, dTop + d))
    else move(cur + d)
  }
  return <Screen lines={lines.slice(0, H)} w={W} onMouseDown={onMouseDown} onMouseScroll={onMouseScroll} />
}

function statsLines(root: Span, W: number): Line[] {
  const g = aggregate(root)
  const L: Line[] = []
  const h = (t: string, c: string) => {
    L.push([])
    L.push([{ t: " " + t + " ", fg: T.bg, bg: c, b: true }])
  }
  L.push([
    { t: " ", fg: T.text }, { t: `${g.llm} LLM calls`, fg: T.llm, b: true }, { t: ` Σ ${fmtDur(g.llmTime)}   `, fg: T.muted },
    { t: `${g.tool} tool calls`, fg: T.tool, b: true }, { t: ` Σ ${fmtDur(g.toolTime)}   `, fg: T.muted },
    { t: `${g.agent} subagents   `, fg: T.agent }, { t: `${g.errors} errors`, fg: g.errors ? T.error : T.muted },
  ])
  L.push([{ t: ` tokens  out ${g.tokens.output.toLocaleString()} · reasoning ${g.tokens.reasoning.toLocaleString()} · in ${g.tokens.input.toLocaleString()} · cache read ${g.tokens.cacheRead.toLocaleString()} · cache write ${g.tokens.cacheWrite.toLocaleString()}`, fg: T.muted }])
  h("TOOLS BY TOTAL TIME", T.tool)
  const nameW = Math.min(36, Math.max(16, Math.floor(W * 0.25)))
  const maxTotal = Math.max(0.001, ...[...g.byTool.values()].map((t) => t.total))
  const barW = Math.max(10, W - nameW - 50)
  L.push([{ t: " " + padEnd("tool", nameW) + padStart("calls", 7) + padStart("err", 5) + padStart("total", 9) + padStart("p50", 8) + padStart("max", 8) + "  share", fg: T.faint }])
  for (const [name, t] of [...g.byTool].sort((a, b) => b[1].total - a[1].total)) {
    const d = [...t.durs].sort((a, b) => a - b)
    const n = Math.max(1, Math.round((t.total / maxTotal) * barW))
    L.push([
      { t: " " + padEnd(name, nameW), fg: T.tool },
      { t: padStart(String(t.n), 7), fg: T.text },
      { t: padStart(t.err ? String(t.err) : "", 5), fg: T.error },
      { t: padStart(fmtDur(t.total), 9), fg: T.bright, b: true },
      { t: padStart(fmtDur(d[Math.floor(d.length / 2)] ?? 0), 8), fg: T.muted },
      { t: padStart(fmtDur(t.max), 8), fg: T.muted },
      { t: "  " + "█".repeat(n), fg: T.tool },
    ])
  }
  h("SLOWEST SPANS", T.warn)
  const slow = [...root.walk()].filter((s) => (s.kind === "llm" || s.kind === "tool") && s.duration).sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0)).slice(0, 20)
  for (const s of slow)
    L.push([
      { t: padStart(fmtDur(s.duration), 9), fg: T.bright, b: true },
      { t: "  " + padEnd(s.kind, 6), fg: KIND_COLOR[s.kind] },
      { t: padStart(s.turn() ? `turn ${s.turn()!.attrs.index}` : "", 9) + "  ", fg: T.faint },
      { t: s.name, fg: T.text },
    ])
  h("MODELS", T.llm)
  for (const [m, n] of g.models) L.push([{ t: " " + padEnd(m, 40), fg: T.llm }, { t: padStart(String(n), 6), fg: T.text }])
  return L
}

// ====================================================================== app

type View = { kind: "picker" } | { kind: "loading"; ref: SessionRef } | { kind: "trace"; handle: SessionHandle } | { kind: "error"; msg: string }

function App({ initial, follow, only }: { initial?: SessionRef; follow: boolean; only?: AgentId[] }) {
  const renderer = useRenderer()
  const { width: W, height: H } = useTerminalDimensions()
  const [sessions, setSessions] = useState<SessionRef[]>([])
  const [scanning, setScanning] = useState<string[]>(ADAPTERS.filter((a) => !only || only.includes(a.id)).map((a) => a.label))
  const [errors, setErrors] = useState<string[]>([])
  const [view, setView] = useState<View>(initial ? { kind: "loading", ref: initial } : { kind: "picker" })
  const pickerState = useRef({ cursor: 0, filter: "", agent: null as AgentId | null }).current
  const quit = () => {
    renderer.destroy()
    process.exit(0)
  }

  // progressive discovery, one adapter per tick so the list fills in as it goes
  useEffect(() => {
    const queue = ADAPTERS.filter((a) => !only || only.includes(a.id))
    let cancelled = false
    const step = () => {
      const a = queue.shift()
      if (!a || cancelled) return
      try {
        const found = a.discover()
        setSessions((s) => [...s, ...found].sort((x, y) => y.updated - x.updated))
      } catch (e: any) {
        setErrors((x) => [...x, `${a.label}: ${e?.message ?? e}`])
      }
      setScanning((s) => s.filter((l) => l !== a.label))
      setTimeout(step, 0)
    }
    setTimeout(step, 30)
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (view.kind !== "loading") return
    const t = setTimeout(() => {
      try {
        const h = adapterFor(view.ref.agent).open(view.ref)
        h.poll()
        setView({ kind: "trace", handle: h })
      } catch (e: any) {
        setView({ kind: "error", msg: `${agentLabel(view.ref.agent)}: ${e?.stack ?? e}` })
      }
    }, 20)
    return () => clearTimeout(t)
  }, [view])

  useKeyboard((k) => {
    if (k.ctrl && k.name === "c") quit()
    if (view.kind === "error" && (k.name === "escape" || k.sequence === "q")) setView({ kind: "picker" })
  })

  if (view.kind === "picker")
    return <Picker sessions={sessions} scanning={scanning} errors={errors} state={pickerState} onQuit={quit} onOpen={(ref) => setView({ kind: "loading", ref })} />
  if (view.kind === "trace")
    return <Trace key={view.handle.ref.id} handle={view.handle} follow={follow} onBack={() => setView({ kind: "picker" })} />
  const msg: Line[] =
    view.kind === "loading"
      ? [[], [{ t: "  loading ", fg: T.muted }, { t: view.ref.title, fg: T.bright, b: true }, { t: "  ·  " + agentLabel(view.ref.agent), fg: agentColor(view.ref.agent) }]]
      : [[], ...view.msg.split("\n").slice(0, H - 3).map((l) => [{ t: "  " + l, fg: T.error }] as Line), [], [{ t: "  esc to go back", fg: T.muted }]]
  return <Screen lines={msg} w={W} />
}

export async function runApp(opts: { initial?: SessionRef; follow: boolean; only?: AgentId[] }) {
  const renderer = await createCliRenderer({ exitOnCtrlC: false, useMouse: true, backgroundColor: T.bg, targetFps: 30 })
  createRoot(renderer).render(<App {...opts} />)
}

export { App }
