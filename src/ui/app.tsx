import { createCliRenderer, type KeyEvent, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import { createRoot, useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react"
import { useEffect, useMemo, useRef, useState } from "react"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ADAPTERS, adapterFor } from "../adapters"
import { fmtDur, humanTokens, oneLine, tildify } from "../core/format"
import type { AgentId, SessionHandle, SessionRef } from "../core/session"
import { aggregate, Span } from "../core/span"
import type { DetailTab } from "./detail"
import { DetailView, spanSig, type ImageProtocol } from "./DetailView"
import { imagesFor } from "../view/blocks"
import { fit, LineView, padEnd, padStart, width, type Line, type Seg } from "./lines"
import { shownAs } from "../view/tree"
import { buildRun } from "../view/rows"
import { isLive, LIVE_WINDOW_S, matches } from "../view/list"
import { axis, buildRows, hasKids, laneHeader, rowLines, type TreeState, type ViewMode } from "./tree"
import { applyPalette, isSolidBackground, onThemeChange, T, themeEpoch, TYPE } from "./theme"


function stamp(ts: number): string {
  const d = new Date(ts * 1000)
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
function size(n: number) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : n ? `${n} B` : ""
}

const agentColor = (id: AgentId) => ADAPTERS.find((a) => a.id === id)?.color ?? T.accent
const agentLabel = (id: AgentId) => ADAPTERS.find((a) => a.id === id)?.label ?? id

function pill(label: string, value: string, fg: string = T.text): Seg[] {
  return label ? [{ t: ` ${label} `, fg: T.muted, bg: T.pill }, { t: `${value} `, fg, bg: T.pill, b: true }] : [{ t: ` ${value} `, fg, bg: T.pill }]
}
function joinPills(ps: Seg[][]): Line {
  const l: Line = []
  ps.forEach((p, i) => {
    if (i) l.push({ t: " " })
    l.push(...p)
  })
  return l
}
function keys(pairs: [string, string][]): Line {
  const l: Line = [{ t: " " }]
  for (const [k, v] of pairs) l.push({ t: ` ${k} `, fg: T.text, bg: T.pill }, { t: ` ${v}  `, fg: T.faint })
  return l
}
function lw(l: Line) {
  return l.reduce((a, s) => a + width(s.t), 0)
}
/** Left part + right part on one line of width w. */
function spread(left: Line, right: Line, w: number): Line {
  const room = w - lw(right)
  return [...fit(left, Math.max(0, room)), ...right]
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

// ====================================================================== sessions list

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
  const nav: (AgentId | null)[] = [null, ...ADAPTERS.map((a) => a.id).filter((id) => counts.get(id))]
  const q = filter.toLowerCase()
  const shown = sessions.filter((s) => matches(s, q, agent))
  const cur = Math.min(cursor, Math.max(0, shown.length - 1))
  const SW = 26
  const MW = W - SW - 1
  const tableTop = 6
  const listH = Math.max(1, H - tableTop - 1)
  const top = Math.max(0, Math.min(cur - Math.floor(listH / 2), shown.length - listH))
  state.cursor = cur
  state.filter = filter
  state.agent = agent

  const setNav = (i: number) => {
    setAgent(nav[(i + nav.length) % nav.length] ?? null)
    setCursor(0)
  }
  useKeyboard((k: KeyEvent) => {
    if (typing) {
      if (["return", "escape", "down", "up"].includes(k.name)) {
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
        return filter ? setFilter("") : undefined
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
        return shown[cur] ? onOpen(shown[cur]!) : undefined
      case "tab":
        return setNav(nav.indexOf(agent) + (k.shift ? -1 : 1))
      case "left":
        return setNav(nav.indexOf(agent) - 1)
      case "right":
        return setNav(nav.indexOf(agent) + 1)
    }
    if (k.sequence === "/") setTyping(true)
    else if (k.sequence === "g") setCursor(0)
    else if (k.sequence === "G") setCursor(n - 1)
    else if (k.sequence && /^[0-9]$/.test(k.sequence)) setNav(Number(k.sequence))
  })

  // sidebar
  const side: Line[] = []
  side.push([{ t: " ◆ ", fg: T.bright, b: true }, { t: "atrace", fg: T.bright, b: true }])
  side.push([{ t: "   agent traces", fg: T.faint }])
  side.push([])
  side.push([{ t: "  TRACING", fg: T.faint, b: true }])
  nav.forEach((id, i) => {
    const sel = id === agent
    const bg = sel ? T.sel : undefined
    const label = id ? agentLabel(id) : "All traces"
    const n = id ? counts.get(id) ?? 0 : sessions.length
    side.push([
      { t: sel ? " ▎" : "  ", fg: T.bright, bg },
      { t: id ? "● " : "◇ ", fg: id ? agentColor(id) : T.muted, bg },
      { t: padEnd(label, SW - 12), fg: sel ? T.bright : T.text, bg, b: sel },
      { t: padStart(String(n), 5), fg: T.faint, bg },
      { t: padStart(i <= 9 ? String(i) : "", 3), fg: T.ghost, bg },
      { t: " ", bg },
    ])
  })
  if (scanning.length) {
    side.push([])
    side.push([{ t: "  scanning…", fg: T.warn }])
    for (const s of scanning.slice(0, 4)) side.push([{ t: "   " + s, fg: T.faint }])
  }

  // main
  const main: Line[] = []
  const heading = agent ? agentLabel(agent) : "Traces"
  main.push(spread([{ t: " " + heading, fg: T.bright, b: true }], [{ t: `${shown.length} of ${sessions.length} sessions `, fg: T.faint }], MW))
  main.push([])
  const boxC = typing ? T.borderFocus : T.border
  main.push([{ t: " ╭" + "─".repeat(Math.max(0, MW - 4)) + "╮", fg: boxC }])
  main.push([
    { t: " │ ", fg: boxC }, { t: "⌕ ", fg: T.muted },
    ...fit(filter || typing ? [{ t: filter + (typing ? "▏" : ""), fg: T.bright }] : [{ t: "Search by name, project or id   ( / )", fg: T.faint }], Math.max(0, MW - 8)),
    { t: "│", fg: boxC },
  ])
  main.push([{ t: " ╰" + "─".repeat(Math.max(0, MW - 4)) + "╯", fg: boxC }])
  const projW = Math.min(30, Math.max(14, Math.floor(MW * 0.2)))
  const nameW = Math.max(16, MW - 2 - 21 - 14 - projW - 9 - 3)
  main.push([
    { t: "   " + padEnd("Timestamp", 21) + padEnd("Name", nameW) + " " + padEnd("Agent", 14) + padEnd("Project", projW) + padStart("Size", 9), fg: T.muted, b: true },
  ])
  const now = Date.now() / 1000
  for (let i = top; i < Math.min(shown.length, top + listH); i++) {
    const s = shown[i]!
    const sel = i === cur
    const bg = sel ? T.sel : undefined
    const live = isLive(s, now)
    main.push([
      { t: sel ? " ▎" : "  ", fg: T.bright, bg },
      { t: live ? "●" : " ", fg: T.live, bg },
      { t: padEnd(stamp(s.updated), 21), fg: live ? T.live : T.muted, bg },
      { t: padEnd(oneLine(s.title, 400), nameW), fg: sel ? T.bright : T.text, bg, b: sel },
      { t: " ", bg },
      { t: "● ", fg: agentColor(s.agent), bg },
      { t: padEnd(agentLabel(s.agent), 12), fg: T.text, bg },
      { t: padEnd(tildify(s.cwd), projW), fg: T.muted, bg },
      { t: padStart(size(s.size), 9), fg: T.faint, bg },
      { t: " ".repeat(W), bg },
    ])
  }
  if (!shown.length) main.push([{ t: scanning.length ? "   looking for sessions…" : "   No sessions match", fg: T.muted }])

  const lines: Line[] = []
  for (let y = 0; y < H - 1; y++) lines.push([...fit(side[y] ?? [], SW, T.panel), { t: "│", fg: T.border }, ...(main[y] ?? [])])
  const errs: Line = errors.length ? [{ t: ` ⚠ ${errors.join("; ")}`, fg: T.error }] : []
  lines.push([...keys([["↑↓", "move"], ["enter", "open"], ["/", "search"], ["tab", "agent"], ["q", "quit"]]), ...errs])

  const onMouseDown = (e: MouseEvent) => {
    if (e.x < SW) {
      const i = e.y - 4
      if (i >= 0 && i < nav.length) setNav(i)
      return
    }
    if (e.y === 3) return setTyping(true)
    const row = e.y - tableTop + top
    if (e.y >= tableTop && row < shown.length) {
      if (row === cur && shown[row]) onOpen(shown[row]!)
      else setCursor(row)
    }
  }
  const onMouseScroll = (e: MouseEvent) => {
    const d = e.scroll?.direction === "up" ? -3 : e.scroll?.direction === "down" ? 3 : 0
    setCursor(Math.max(0, Math.min(shown.length - 1, cur + d)))
  }
  return <Screen lines={lines} w={W} onMouseDown={onMouseDown} onMouseScroll={onMouseScroll} />
}

// ====================================================================== trace

function Trace({ handle, follow: follow0, onBack }: { handle: SessionHandle; follow: boolean; onBack: () => void }) {
  const { width: W, height: H } = useTerminalDimensions()
  const [version, setVersion] = useState(0)
  const expanded = useRef(new Set<string>()).current
  const [cursor, setCursor] = useState(0)
  const [zoomIds, setZoomIds] = useState<string[]>([])
  const [showHooks, setShowHooks] = useState(false)
  /** most lines a tree row may take: 3, 2 or 1 (d cycles) */
  const [density, setDensity] = useState(3)
  const [follow, setFollow] = useState(follow0)
  const [focus, setFocus] = useState<"tree" | "detail">("tree")
  const [maxed, setMaxed] = useState(false)
  const [stats, setStats] = useState(false)
  const [statsTop, setStatsTop] = useState(0)
  const [typing, setTyping] = useState(false)
  const [query, setQuery] = useState("")
  const [matches, setMatches] = useState<Set<string>>(new Set())
  const [flash, setFlash] = useState("")
  const [mode, setMode] = useState<ViewMode>("tree")
  const [tab, setTab] = useState<DetailTab>("preview")
  const [imageProtocol, setImageProtocol] = useState<ImageProtocol>((["auto", "blocks", "kitty"].includes(process.env.ATRACE_IMAGES ?? "") ? process.env.ATRACE_IMAGES : "auto") as ImageProtocol)
  const scrollRef = useRef<ScrollBoxRenderable>(null)
  const lastWrite = useRef(handle.lastWrite())
  const initialized = useRef(false)
  const topRef = useRef(0)

  const root = handle.root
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
    expanded.add(root.id)
    const turns = root.children.filter((c) => c.kind === "turn")
    const last = turns[turns.length - 1]
    if (last) expanded.add(last.id)
  }
  expanded.add(root.id) // the trace root stays open (its id survives rebuilds)

  const rows = useMemo(() => buildRows(st), [version, zoom, showHooks, expanded.size, root])
  const liveNow = Date.now() / 1000 - lastWrite.current < LIVE_WINDOW_S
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

  useEffect(() => {
    const idx = rows.map((r, i) => [r, i] as const).filter(([r]) => r.sp.kind === "turn")
    setCursor(follow ? rows.length - 1 : (idx[idx.length - 1]?.[1] ?? 0))
  }, [])

  useEffect(() => {
    const t = setInterval(() => {
      const lwr = handle.lastWrite()
      if (lwr !== lastWrite.current) {
        lastWrite.current = lwr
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
      if (Date.now() / 1000 - lastWrite.current < LIVE_WINDOW_S) setVersion((v) => v + 1)
    }, 1000)
    return () => clearInterval(t)
  }, [handle, follow])

  // stay on the same span when rows change underneath without the user moving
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

  useEffect(() => {
    if (!flash) return
    const t = setTimeout(() => setFlash(""), 2500)
    return () => clearTimeout(t)
  }, [flash])

  // ---------------- layout
  const meta = handle.meta()
  root.name = meta.title // the TRACE row is named like the session, not by its file id
  const headerH = 3 + (meta.notes?.length ? 1 : 0)
  const bodyH = Math.max(4, H - headerH - 1)
  const wide = W >= 120
  const leftW = maxed ? 0 : !wide ? W : mode === "timeline" ? Math.floor(W * 0.6) : Math.max(56, Math.min(100, Math.floor(W * 0.45)))
  const detailW = maxed ? W : wide ? W - leftW - 1 : W
  const treeH = maxed ? 0 : wide ? bodyH : Math.max(4, Math.floor(bodyH * 0.55))
  const detailH = maxed ? bodyH : wide ? bodyH : bodyH - treeH
  const listH = Math.max(1, treeH - 2)
  const laneW = mode === "timeline" ? Math.max(12, Math.floor(leftW * 0.5)) : 0

  // rows can take several lines (turn prompts, what a model said): draw rows from `top` until the tree is
  // full, moving `top` so the cursor's whole row is on screen
  const rowOpts = (i: number) => ({ selected: i === cur, match: matches.has(rows[i]!.sp.id), now, maxTurn, mode, laneW, maxLines: density })
  const drawn = new Map<number, Line[]>()
  const linesOf = (i: number) => {
    let l = drawn.get(i)
    if (!l) drawn.set(i, (l = rowLines(rows[i]!, st, leftW, rowOpts(i))))
    return l
  }
  let top = Math.max(0, Math.min(topRef.current, rows.length - 1))
  if (cur < top) top = cur
  for (let used = 0, i = cur; i >= top; i--) {
    used += linesOf(i).length
    if (used > listH) {
      top = i + 1
      break
    }
  }
  // don't leave empty space at the bottom when the rows above could fill it
  for (let used = 0, i = top; i < rows.length; i++) {
    used += linesOf(i).length
    if (i === rows.length - 1 && used < listH) while (top > 0 && used + linesOf(top - 1).length <= listH) used += linesOf(--top).length
  }
  topRef.current = top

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
  const cycleImages = () => {
    const next: ImageProtocol = imageProtocol === "auto" ? "blocks" : imageProtocol === "blocks" ? "kitty" : "auto"
    setImageProtocol(next)
    setFlash(next === "auto" ? "images: auto (kitty graphics when the terminal supports them)" : next === "kitty" ? "images: kitty graphics forced" : "images: block characters")
  }
  /** Write the selected observation's images to temp files and open them in the system viewer. */
  const openImages = () => {
    const imgs: { mime: string; b64: string }[] = []
    if (sel) for (const x of [sel, ...(sel.kind === "llm" ? (sel.parent?.children ?? []) : [])]) imgs.push(...imagesFor(x.attrs.prompt ?? x.attrs.text, x.attrs.images))
    if (sel?.kind === "llm" && sel.parent) imgs.push(...imagesFor(sel.parent.attrs.prompt, sel.parent.attrs.images))
    if (!imgs.length) return setFlash("no images on this observation")
    const dir = mkdtempSync(join(tmpdir(), "atrace-img-"))
    const files = imgs.slice(0, 8).map((im, n) => {
      const f = join(dir, `image-${n + 1}.${im.mime.split("/")[1]?.replace("jpeg", "jpg") ?? "png"}`)
      writeFileSync(f, Buffer.from(im.b64, "base64"))
      return f
    })
    Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", ...files], { stdout: "ignore", stderr: "ignore" })
    setFlash(`opened ${files.length} image${files.length > 1 ? "s" : ""} in the system viewer`)
  }
  const toParent = () => {
    const p = sel?.parent && shownAs(sel.parent, { hooks: showHooks }) // a folded subagent is shown by its tool's row
    if (!p || sel === zoom) return
    const i = rows.findIndex((r) => r.sp === p)
    if (i >= 0) move(i)
  }
  const runSearch = (q: string) => {
    const ql = q.toLowerCase()
    const hits = new Set<string>()
    if (ql)
      for (const sp of zoom.walk()) {
        const hay = [sp.name, sp.attrs.prompt, sp.attrs.output, sp.attrs.text, sp.attrs.thinking, sp.attrs.input]
          .map((v) => (v == null ? "" : typeof v === "string" ? v : JSON.stringify(v))).join("\n").toLowerCase()
        if (hay.includes(ql)) {
          hits.add(shownAs(sp, { hooks: showHooks }).id)
          for (const a of sp.ancestors()) expanded.add(a.id)
        }
      }
    setMatches(hits)
    setFlash(ql ? (hits.size ? `${hits.size} matches · n / N to cycle` : "no matches") : "")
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
    move(dir > 0 ? (idx.find((i) => i > cur) ?? idx[0]!) : ([...idx].reverse().find((i) => i < cur) ?? idx[idx.length - 1]!))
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
    if (s === "v") return setTab(tab === "preview" ? "json" : "preview")
    if (focus === "detail" || maxed) {
      const sb = scrollRef.current
      const page = Math.max(1, detailH - 8)
      if (k.name === "down" || s === "j") return sb?.scrollBy(1)
      if (k.name === "up" || s === "k") return sb?.scrollBy(-1)
      if (k.name === "pagedown" || s === " " || (k.ctrl && k.name === "d")) return sb?.scrollBy(page)
      if (k.name === "pageup" || (k.ctrl && k.name === "u")) return sb?.scrollBy(-page)
      if (s === "g" || k.name === "home") return sb?.scrollTo(0)
      if (s === "G" || k.name === "end") return sb?.scrollTo(1e9)
      if (s === "i") return cycleImages()
      if (s === "p") return openImages()
      if (k.name === "tab" || k.name === "escape" || s === "o" || s === "q" || k.name === "left" || s === "h") {
        setMaxed(false)
        setFocus("tree")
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
        return sel && hasKids(sel, st) && !expanded.has(sel.id) ? toggle(sel, true) : move(cur + 1)
      case "left":
        return sel && expanded.has(sel.id) && hasKids(sel, st) ? toggle(sel, false) : toParent()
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
        return sel && hasKids(sel, st) && !expanded.has(sel.id) ? toggle(sel, true) : move(cur + 1)
      case "h":
        return sel && expanded.has(sel.id) && hasKids(sel, st) ? toggle(sel, false) : toParent()
      case "q":
        if (zoomStack.length) return setZoomStack(zoomStack.slice(0, -1))
        return onBack()
      case "t":
        return setMode(mode === "tree" ? "timeline" : "tree")
      case "e": {
        const base = (sel && sel.kind !== "session" && sel.turn()) || sel || zoom
        for (const x of base.walk()) if (x.children.length) expanded.add(x.id)
        return bump()
      }
      case "E":
        for (const x of zoom.walk()) if (x.children.length) expanded.add(x.id)
        return bump()
      case "c": {
        const t = sel?.turn()
        expanded.clear()
        expanded.add(zoom.id)
        expanded.add(root.id)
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
        setFlash(follow ? "follow off" : "follow on · tracking the newest observation")
        if (!follow) move(rows.length - 1)
        return
      case "i":
        return cycleImages()
      case "p":
        return openImages()
      case "d":
        setDensity((n) => (n === 1 ? 3 : n - 1))
        return setFlash(`rows: up to ${density === 1 ? 3 : density - 1} line${density === 2 ? "" : "s"}`)
      case "H":
        setShowHooks(!showHooks)
        return setFlash(showHooks ? "hooks: only slow (≥250ms) or failed" : "hooks: all")
    }
  })

  // ---------------- compose
  const lines: Line[] = []
  const agentId = handle.ref.agent
  const run = buildRun(zoom, meta, { id: agentId, label: agentLabel(agentId), color: agentColor(agentId) }, { hooks: showHooks, now })
  const crumbs: Line = [
    { t: " Traces", fg: T.muted }, { t: "  ›  ", fg: T.ghost },
    { t: "● ", fg: agentColor(agentId) }, { t: agentLabel(agentId), fg: T.text }, { t: "  ›  ", fg: T.ghost },
    { t: meta.title, fg: T.bright, b: true },
  ]
  if (zoomStack.length) crumbs.push({ t: "  ›  ", fg: T.ghost }, { t: oneLine(zoom.name, 40), fg: T.agent })
  const chips: Line = []
  if (liveNow) chips.push({ t: " ● LIVE ", fg: T.live, bg: T.liveBg, b: true }, { t: " " })
  if (follow) chips.push({ t: " FOLLOW ", fg: T.warn, bg: T.warnBg, b: true }, { t: " " })
  lines.push(spread(crumbs, chips, W))
  // the run header comes from the shared RunSpec (for the zoomed span), the same sentence every surface shows
  lines.push([{ t: " " + run.summary, fg: T.text }, ...(meta.model ? [{ t: `   ${meta.model}`, fg: T.muted }] : [])])
  const env: Seg[] = [{ t: " " + (run.cwd ?? ""), fg: T.faint }]
  if (run.branch) env.push({ t: `   ${run.branch}`, fg: T.faint })
  if (meta.version) env.push({ t: `   ${meta.version}`, fg: T.faint })
  lines.push(env)
  if (run.notes.length) lines.push([{ t: " ⚠ ", fg: T.warn }, { t: run.notes.join(". ") + ".", fg: T.warnText }])

  // tree panel (plain styled lines)
  const tree: Line[] = []
  const rowAtY: number[] = [] // tree line → row index, for clicks
  if (!maxed && !stats) {
    const tabBtn = (name: string, on: boolean): Seg => (on ? { t: ` ${name} `, fg: T.bright, bg: T.pill, b: true } : { t: ` ${name} `, fg: T.faint })
    const toolbar: Line = [{ t: " " }, tabBtn("Tree", mode === "tree"), tabBtn("Timeline", mode === "timeline"), { t: "  t", fg: T.ghost }]
    const searchSeg: Line = typing
      ? [{ t: "⌕ ", fg: T.accent }, { t: query + "▏", fg: T.bright }, { t: " " }]
      : matches.size ? [{ t: `⌕ ${query}  ${matches.size} hits `, fg: T.muted }] : [{ t: "⌕ search  / ", fg: T.ghost }]
    tree.push(spread(toolbar, searchSeg, leftW))
    if (mode === "tree") {
      tree.push([{ t: padEnd("   Name", leftW - 21) + padStart("Tokens", 12) + padStart("Latency", 8) + " ", fg: T.faint }])
    } else {
      const ax = sel ? axis(sel, st, maxTurn, now) : null
      tree.push([{ t: padEnd("   Name", leftW - laneW), fg: T.faint }, ...laneHeader(sel?.kind === "turn" && zoom.kind === "session" ? null : ax, laneW)])
    }
    for (let i = top, used = 0; i < rows.length && used < listH; i++)
      for (const l of linesOf(i)) {
        if (used >= listH) break
        tree.push(l)
        rowAtY.push(i)
        used++
      }
    if (!rows.length) tree.push([{ t: "  no observations", fg: T.muted }])
    while (tree.length < treeH) tree.push([])
  }

  let footer: Line
  if (typing) footer = [{ t: " search ", fg: T.dark ? "#000000" : "#ffffff", bg: T.accent, b: true }, { t: " " + query + "▏", fg: T.bright }, { t: "    enter to search · esc to cancel", fg: T.faint }]
  else if (flash) footer = [{ t: " " + flash, fg: T.accent }]
  else if (stats) footer = keys([["j/k", "scroll"], ["esc", "close"]])
  else if (focus === "detail" || maxed) footer = keys([["j/k", "scroll"], ["space", "page"], ["g/G", "top/end"], ["v", "preview/json"], ["p", "open images"], ["i", "image mode"], ["tab", "back to tree"]])
  else footer = keys([["↑↓", "move"], ["⏎", "fold"], ["t", "tree/timeline"], ["d", "row lines"], ["e", "expand"], ["z", "zoom"], ["/", "search"], ["tab", "detail"], ["v", "json"], ["o", "expand"], ["s", "stats"], ["f", "follow"], ["esc", "back"]])

  const bodyY = headerH
  const treeDown = (e: MouseEvent) => {
    const y = e.y - bodyY
    if (y === 0) {
      if (e.x < 8) setMode("tree")
      else if (e.x < 19) setMode("timeline")
      return
    }
    const i = rowAtY[y - 2]
    if (y >= 2 && i != null) {
      setFocus("tree")
      if (i === cur) toggle(rows[i]!.sp)
      else setCursor(i)
    }
  }
  const treeScroll = (e: MouseEvent) => move(cur + (e.scroll?.direction === "up" ? -3 : e.scroll?.direction === "down" ? 3 : 0))
  const focusC = focus === "detail" || maxed ? T.borderFocus : T.border
  const dH = wide || maxed ? detailH : detailH - 1
  const detailEl = sel ? (
    <DetailView
      sp={sel} sig={`${spanSig(sel)}|${themeEpoch()}`} now={now} width={detailW} height={dH} tab={tab} full={maxed}
      focused={focus === "detail" || maxed} imageProtocol={imageProtocol} scrollRef={scrollRef}
    />
  ) : (
    <text fg={T.muted}> no observations yet</text>
  )
  const treeEl = (
    <box flexDirection="column" width={leftW} height={treeH} onMouseDown={treeDown} onMouseScroll={treeScroll}>
      {tree.map((l, i) => (
        <LineView key={i} line={fit(l, leftW, T.bg)} />
      ))}
    </box>
  )
  let bodyEl
  if (stats) {
    const sl = statsLines(zoom, W)
    bodyEl = (
      <box flexDirection="column" height={bodyH} onMouseScroll={(e: MouseEvent) => setStatsTop((t) => Math.max(0, t + (e.scroll?.direction === "up" ? -3 : 3)))}>
        {sl.slice(statsTop, statsTop + bodyH).map((l, i) => (
          <LineView key={i} line={fit(l, W, T.bg)} />
        ))}
      </box>
    )
  } else if (maxed) {
    bodyEl = <box height={bodyH}>{detailEl}</box>
  } else if (wide) {
    bodyEl = (
      <box flexDirection="row" height={bodyH}>
        {treeEl}
        <box width={1} height={bodyH} border={["left"]} borderColor={focusC} />
        <box width={detailW} height={bodyH} onMouseDown={() => setFocus("detail")}>
          {detailEl}
        </box>
      </box>
    )
  } else {
    bodyEl = (
      <box flexDirection="column" height={bodyH}>
        {treeEl}
        <LineView line={[{ t: "─".repeat(W), fg: focusC }]} />
        <box height={dH} onMouseDown={() => setFocus("detail")}>
          {detailEl}
        </box>
      </box>
    )
  }
  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={T.bg}>
      {lines.slice(0, headerH).map((l, i) => (
        <LineView key={i} line={fit(l, W, T.bg)} />
      ))}
      {bodyEl}
      <LineView line={fit(footer, W, T.bg)} />
    </box>
  )
}

function statsLines(root: Span, W: number): Line[] {
  const g = aggregate(root)
  const L: Line[] = []
  const section = (t: string) => {
    L.push([])
    L.push([{ t: " " + t, fg: T.bright, b: true }])
    L.push([{ t: " " + "─".repeat(Math.max(0, W - 2)), fg: T.border }])
  }
  L.push([])
  L.push([
    { t: " " }, ...joinPills([
      pill("Generations", `${g.llm} · Σ${fmtDur(g.llmTime)}`, TYPE.llm!.fg), pill("Tools", `${g.tool} · Σ${fmtDur(g.toolTime)}`, TYPE.tool!.fg),
      pill("Agents", String(g.agent), TYPE.agent!.fg), pill("Errors", String(g.errors), g.errors ? T.error : T.text),
      pill("Output tokens", g.tokens.output.toLocaleString()), pill("Cache read", g.tokens.cacheRead.toLocaleString()),
    ]),
  ])
  section("Tools by total latency")
  const nameW = Math.min(36, Math.max(16, Math.floor(W * 0.25)))
  const maxTotal = Math.max(0.001, ...[...g.byTool.values()].map((t) => t.total))
  const barW = Math.max(10, W - nameW - 52)
  L.push([{ t: " " + padEnd("Tool", nameW) + padStart("Calls", 7) + padStart("Errors", 8) + padStart("Total", 9) + padStart("p50", 8) + padStart("Max", 8) + "   Share", fg: T.muted }])
  for (const [name, t] of [...g.byTool].sort((a, b) => b[1].total - a[1].total)) {
    const d = [...t.durs].sort((a, b) => a - b)
    L.push([
      { t: " " + padEnd(name, nameW), fg: TYPE.tool!.fg }, { t: padStart(String(t.n), 7), fg: T.text },
      { t: padStart(t.err ? String(t.err) : "", 8), fg: T.error }, { t: padStart(fmtDur(t.total), 9), fg: T.bright, b: true },
      { t: padStart(fmtDur(d[Math.floor(d.length / 2)] ?? 0), 8), fg: T.muted }, { t: padStart(fmtDur(t.max), 8), fg: T.muted },
      { t: "   " + "█".repeat(Math.max(1, Math.round((t.total / maxTotal) * barW))), fg: TYPE.tool!.fg },
    ])
  }
  section("Slowest observations")
  const slow = [...root.walk()].filter((s) => (s.kind === "llm" || s.kind === "tool") && s.duration).sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0)).slice(0, 20)
  for (const s of slow)
    L.push([
      { t: padStart(fmtDur(s.duration), 9), fg: T.bright, b: true }, { t: "  " },
      { t: ` ${padEnd(s.kind === "llm" ? "GEN" : "TOOL", 4)} `, fg: TYPE[s.kind]!.fg, bg: TYPE[s.kind]!.bg, b: true },
      { t: padStart(s.turn() ? `turn ${s.turn()!.attrs.index}` : "", 10) + "  ", fg: T.faint }, { t: s.name, fg: T.text },
    ])
  section("Models")
  for (const [m, n] of g.models) L.push([{ t: " " + padEnd(m, 44), fg: TYPE.llm!.fg }, { t: padStart(String(n), 6), fg: T.text }])
  return L
}

// ====================================================================== app

type View = { kind: "picker" } | { kind: "loading"; ref: SessionRef } | { kind: "trace"; handle: SessionHandle } | { kind: "error"; msg: string }

function App({ initial, follow, only }: { initial?: SessionRef; follow: boolean; only?: AgentId[] }) {
  // redraw everything when the terminal's colors change (light ⇄ dark)
  const [, setThemeVersion] = useState(0)
  useEffect(() => onThemeChange(() => setThemeVersion((v) => v + 1)), [])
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
      ? [[], [{ t: "  Loading trace  ", fg: T.muted }, { t: "● ", fg: agentColor(view.ref.agent) }, { t: view.ref.title, fg: T.bright, b: true }]]
      : [[], ...view.msg.split("\n").slice(0, H - 3).map((l) => [{ t: "  " + l, fg: T.error }] as Line), [], [{ t: "  esc to go back", fg: T.muted }]]
  return <Screen lines={msg} w={W} />
}

export async function runApp(opts: { initial?: SessionRef; follow: boolean; only?: AgentId[] }) {
  const renderer = await createCliRenderer({ exitOnCtrlC: false, useMouse: true, backgroundColor: T.bg, targetFps: 30 })
  // colors come from the terminal: ask for its foreground, background and ANSI palette before the first frame,
  // and again when it switches between light and dark
  const detect = async () => {
    if (isSolidBackground()) return
    const colors = await renderer.getPalette({ timeout: 350, size: 16 }).catch(() => null)
    applyPalette(colors, renderer.themeMode)
  }
  await detect()
  renderer.on("theme_mode", () => void detect())
  createRoot(renderer).render(<App {...opts} />)
}

export { App }
