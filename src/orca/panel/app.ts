/**
 * atrace panel for Orca. Sessions → a run (turns → steps: what the model said + the tools it ran) → detail.
 * Runs in Orca's isolated panel frame; data comes from the plugin worker (orca.plugin.request).
 * Transcript text is only ever inserted as text, or through highlight.js (which escapes it).
 */
import { pickFollow } from "./follow"
import { pierreDiff, releaseDiffs } from "./pierre"
import { h, icon, put, type El, type Kid } from "../../surfaces/dom/h"
import { renderDetailBody, renderDetailHead, renderRow, type DomCtx } from "../../surfaces/dom/render"
import { dur } from "../../view/fmt"
import { SPEC_VERSION, type Action, type DetailSpec, type RowSpec, type RunSpec } from "../../view/spec"

declare const orca: {
  plugin: { request(name: string, input?: unknown, opts?: { timeoutMs?: number }): Promise<any> }
  host: { call(method: string, params?: unknown): Promise<any>; has(method: string): boolean }
  on(event: string, handler: (p: any) => void): unknown
}

const byId = (id: string) => document.getElementById(id)

// ---------------------------------------------------------------- formatting
function ago(ts: number): string {
  const d = Date.now() / 1000 - ts
  if (d < 60) return "just now"
  if (d < 3600) return `${Math.floor(d / 60)} min ago`
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`
  return new Date(ts * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}
/** Short time label that fits the day group it sits in. */
function when(ts: number, group: string): string {
  const d = new Date(ts * 1000)
  if (group === "Today") return ago(ts)
  if (group === "Yesterday") return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  if (group === "Earlier this week") return d.toLocaleDateString(undefined, { weekday: "short" })
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

function dayGroup(ts: number): string {
  const now = new Date(), d = new Date(ts * 1000)
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(now) - start(d)) / 86400000)
  if (days <= 0) return "Today"
  if (days === 1) return "Yesterday"
  if (days < 7) return "Earlier this week"
  if (days < 31) return "Earlier this month"
  return "Older"
}
const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~")

/** Every answer carries the spec version it was built with; a mismatch means the panel and worker disagree. */
async function req(name: string, input?: unknown, timeoutMs = 60000): Promise<any> {
  const r = await orca.plugin.request(name, input, { timeoutMs })
  if (r && typeof r === "object" && "v" in r && r.v !== SPEC_VERSION && !S.skew) {
    S.skew = true
    document.body.prepend(h("p", { class: "hint bad skew" }, "This panel and the atrace worker are different versions. Close and reopen the panel to load the new one."))
  }
  return r
}

// ---------------------------------------------------------------- state
type Row = RowSpec
interface Trace {
  version: number
  session: { agent: string; id: string }
  run: RunSpec
  maxTurn: number
  lastWrite: number
}

const S = {
  view: "list" as "list" | "run",
  sessions: [] as any[],
  agents: [] as any[],
  agentFilter: "",
  q: "",
  session: null as null | { agent: string; id: string },
  trace: null as Trace | null,
  kids: new Map<string, { rows: Row[]; total: number }>(),
  expanded: new Set<string>(),
  selected: null as string | null,
  tab: "preview" as "preview" | "json",
  skew: false,
  full: false,
  detail: null as null | { spec: DetailSpec } | { error: string },
  detailKey: "",
  showDetailNarrow: false,
  showHooks: false,
  version: 0,
  live: false,
  loading: "",
  error: "",
  follow: false,
  followAvailable: false,
  followNote: "",
  wsAgents: [] as any[],
  pinned: null as string | null,
}

// ---------------------------------------------------------------- persistence (worker writes ~/.config/atrace)
let saveTimer: any
function saveState() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => void req("ui.state.set", { session: S.view === "run" ? S.session : null, selected: S.selected, follow: S.follow, detail: S.showDetailNarrow }).catch(() => {}), 400)
}

// ---------------------------------------------------------------- data
async function loadSessions(refresh = false) {
  S.loading = "Looking for agent sessions on this machine…"
  if (S.view === "list") renderList()
  try {
    const r = await req("sessions.list", { refresh })
    S.sessions = r.sessions
    S.agents = r.agents
    S.error = ""
  } catch (e: any) {
    S.error = `Couldn't list sessions: ${e.message ?? e}`
  }
  S.loading = ""
  if (S.view === "list") renderList()
}

async function fetchKids(span: string, offset = 0) {
  if (!S.session) return
  const r = await req("trace.children", { ...S.session, span, offset, hooks: S.showHooks })
  const prev = offset ? S.kids.get(span)?.rows ?? [] : []
  S.kids.set(span, { rows: [...prev, ...r.rows], total: r.total })
}

async function openSession(agent: string, id: string, restore?: string | null) {
  S.view = "run"
  S.session = { agent, id }
  S.trace = null
  S.kids.clear()
  S.expanded.clear()
  S.detail = null
  S.detailKey = ""
  S.selected = null
  S.showDetailNarrow = false
  S.loading = "Reading the session…"
  S.error = ""
  render()
  try {
    const t: Trace = await req("trace.open", { ...S.session, hooks: S.showHooks }, 120000)
    S.trace = t
    S.version = t.version
    S.live = Date.now() / 1000 - t.lastWrite < 120
    const root = t.run.root.id
    S.expanded.add(root)
    await fetchKids(root)
    const turns = S.kids.get(root)!.rows.filter((r) => r.kind === "turn")
    const last = turns[turns.length - 1]
    if (last) {
      S.expanded.add(last.id)
      await fetchKids(last.id)
      S.selected = last.id
    }
    if (restore) await reveal(restore)
  } catch (e: any) {
    S.error = `Couldn't read this session: ${e.message ?? e}`
  }
  S.loading = ""
  render()
  if (S.selected) {
    void loadDetail()
    scrollSelectedIntoView()
  }
  saveState()
}

/** Load and expand the rows down to a span; returns the id of the row that shows it. */
async function reveal(id: string): Promise<string> {
  if (!S.session) return id
  const r = await req("trace.reveal", { ...S.session, span: id, hooks: S.showHooks })
  if (!r.path?.length) return id
  for (const k of r.kids) S.kids.set(k.span, { rows: k.rows, total: k.total })
  for (const p of r.path) S.expanded.add(p)
  const sel: string = r.select ?? id
  // reveal sends each level's first page; page on when the step lies further down a long turn
  for (let i = 0; i < r.path.length; i++) {
    const span = r.path[i], want = r.path[i + 1] ?? sel
    for (let k = S.kids.get(span); k && !k.rows.some((x) => x.id === want) && k.rows.length < k.total; k = S.kids.get(span)) await fetchKids(span, k.rows.length)
  }
  S.selected = sel
  return sel
}

async function loadDetail() {
  if (!S.session || !S.selected) return
  const key = `${S.selected}|${S.tab}|${S.full}|${S.version}`
  if (S.detailKey === key) return
  S.detailKey = key
  try {
    const d = await req("trace.detail", { ...S.session, span: S.selected, raw: S.tab === "json", full: S.full })
    if (S.detailKey !== key) return
    // live sessions refetch on every write: keep the drawn detail (diffs, scroll) when this step didn't change
    const same = S.detail && !("error" in S.detail) && JSON.stringify(S.detail) === JSON.stringify(d)
    S.detail = d
    if (same) return
  } catch (e: any) {
    if (S.detailKey === key) S.detail = { error: `Couldn't load this step: ${e.message ?? e}` }
  }
  renderDetail()
}

async function toggle(id: string, kids: number) {
  if (!kids) return
  if (S.expanded.has(id)) S.expanded.delete(id)
  else {
    S.expanded.add(id)
    if (!S.kids.has(id)) await fetchKids(id)
  }
  renderRun()
}

async function select(id: string) {
  if (!flatRows().some((f) => f.row.id === id)) id = await reveal(id)
  S.selected = id
  S.full = false
  S.showDetailNarrow = true
  renderRun()
  renderDetail()
  scrollSelectedIntoView()
  void loadDetail()
  saveState()
}

let polling = false
async function pollLive() {
  if (polling || S.view !== "run" || !S.session || document.visibilityState !== "visible") return
  polling = true
  try {
    const p = await req("trace.poll", S.session)
    const wasLive = S.live
    S.live = p.live
    if (p.changed) {
      S.version = p.version
      const t: Trace = await req("trace.open", { ...S.session, hooks: S.showHooks })
      S.trace = t
      for (const id of [...S.kids.keys()]) if (id === t.run.root.id || S.expanded.has(id)) await fetchKids(id)
      renderHeader()
      renderRun()
      if (S.selected) void loadDetail()
    } else if (wasLive !== S.live) renderHeader()
  } catch {}
  polling = false
}
setInterval(pollLive, 1500)

// ---------------------------------------------------------------- follow the focused workspace's agent
/** Show why Follow isn't showing a run; redraws only when the message changes (a list redraw resets the search box). */
function followNote(text: string) {
  if (S.followNote === text) return
  S.followNote = text
  if (S.view === "list") renderList()
  else renderHeader()
}

async function followTick() {
  if (!S.follow) return
  let agents: any[] = []
  try {
    agents = (await orca.host.call("agents.list", {}))?.agents ?? []
  } catch (e: any) {
    followNote(e?.code === "capability_denied" || e?.code === "not_permitted" ? "Orca hasn't granted this plugin access to agents." : `Couldn't read agents: ${e?.message ?? e}`)
    return
  }
  S.wsAgents = agents.filter((a) => a.sessionId)
  const pick = pickFollow(S.wsAgents, S.pinned)
  if (!pick) {
    followNote(agents.length ? "The agents in this workspace haven't reported a session yet." : "No agents are running in the focused workspace. Start one there and this panel will switch to it.")
    return
  }
  let ref = S.sessions.find((s) => s.id === pick.sessionId)
  if (!ref) {
    await loadSessions(true)
    ref = S.sessions.find((s) => s.id === pick.sessionId)
  }
  if (!ref) {
    followNote(`${pick.title ?? pick.agent ?? "This agent"} hasn't written a transcript atrace can read yet.`)
    return
  }
  S.followNote = ""
  if (!S.session || S.session.id !== ref.id || S.view !== "run") await openSession(ref.agent, ref.id)
  else renderHeader()
}

function setupFollow() {
  S.followAvailable = !!orca.host?.has?.("agents.list")
  if (!S.followAvailable) return
  orca.on("workspace.changed", () => {
    S.pinned = null
    void followTick()
  })
  orca.on("agent.status.changed", () => void followTick())
}

// ---------------------------------------------------------------- tree flattening
/** x: extra indent (px) inherited from grouped ancestors, so a grouped row's children sit under it */
interface Flat { row: Row; depth: number; x: number; axis: [number, number] | null; grouped: boolean; more?: { span: string; offset: number } }

const GROUP_INDENT = 20 // matches .step.grouped in index.html
function flatRows(): Flat[] {
  if (!S.trace) return []
  const out: Flat[] = []
  const rec = (span: string, depth: number, x: number, axis: [number, number] | null) => {
    const k = S.kids.get(span)
    if (!k) return
    let lastLlm: string | null = null
    for (const r of k.rows) {
      let ax = axis
      if (r.kind === "turn" || r.kind === "agent") ax = r.start != null && r.end != null ? [r.start, Math.max(r.end, r.start + 0.001)] : null
      const grouped = (r.kind === "tool" || r.kind === "server") && !!r.llm && r.llm === lastLlm
      if (r.kind === "llm") lastLlm = r.id
      out.push({ row: r, depth, x, axis: r.kind === "turn" ? null : ax, grouped })
      if (S.expanded.has(r.id)) rec(r.id, depth + 1, grouped ? x + GROUP_INDENT : x, ax)
    }
    if (k.rows.length < k.total) out.push({ row: MORE, depth, x, axis: null, grouped: false, more: { span, offset: k.rows.length } })
  }
  rec(S.trace.run.root.id, 0, 0, null)
  return out
}
const MORE: Row = { id: "more", kind: "event", icon: "event", style: "quiet", label: "", kids: 0, start: null, end: null, dur: null, durText: "" }

// ---------------------------------------------------------------- render: shell
function render() {
  const app = byId("app")!
  if (S.view === "list") {
    put(app, h("div", { class: "list-view", id: "list" }))
    renderList()
    return
  }
  put(app, h("div", { class: "run-view" },
    h("header", { id: "head" }),
    h("div", { class: "split", id: "split" }, h("nav", { class: "run", id: "run", tabindex: "0" }), h("article", { class: "detail", id: "detail" }))))
  renderHeader()
  renderRun()
  renderDetail()
}

// ---------------------------------------------------------------- render: session list
function renderList() {
  const root = byId("list")
  if (!root) return
  const counts = new Map<string, number>()
  for (const s of S.sessions) counts.set(s.agent, (counts.get(s.agent) ?? 0) + 1)
  const search = h("input", { class: "search", type: "search", placeholder: "Search by title, folder or id", value: S.q, "aria-label": "Search sessions" }) as HTMLInputElement
  search.addEventListener("input", () => {
    S.q = search.value
    renderSessionRows()
  })
  const followBtn = S.followAvailable
    ? h("button", { class: `follow ${S.follow ? "on" : ""}`, title: "Show the agent you're working with in the focused workspace", onclick: () => setFollow(!S.follow) }, icon("follow"), S.follow ? "Following" : "Follow")
    : null
  put(root,
    h("div", { class: "list-head" },
      h("h1", {}, "Agent runs"),
      followBtn,
      h("button", { class: "icon-btn", title: "Look for new sessions", "aria-label": "Rescan", onclick: () => loadSessions(true) }, icon("refresh"))),
    search,
    h("div", { class: "filters", role: "tablist" },
      h("button", { class: `filter ${S.agentFilter ? "" : "on"}`, onclick: () => { S.agentFilter = ""; renderList() } }, "All agents"),
      ...S.agents.filter((a) => counts.get(a.id)).map((a) =>
        h("button", { class: `filter ${S.agentFilter === a.id ? "on" : ""}`, onclick: () => { S.agentFilter = a.id; renderList() } },
          h("span", { class: "swatch", style: { "--c": a.color } }), a.label, h("span", { class: "count" }, String(counts.get(a.id)))))),
    S.follow && S.followNote ? h("p", { class: "hint follow-note" }, S.followNote) : null,
    S.loading ? h("p", { class: "hint" }, S.loading) : null,
    S.error ? h("p", { class: "hint bad" }, S.error) : null,
    h("div", { class: "sessions", id: "session-rows" }))
  renderSessionRows()
}

function renderSessionRows() {
  const box = byId("session-rows")
  if (!box) return
  const q = S.q.toLowerCase()
  const now = Date.now() / 1000
  const shown = S.sessions.filter((s) => (!S.agentFilter || s.agent === S.agentFilter) && (!q || `${s.title} ${s.cwd} ${s.id} ${s.agentLabel}`.toLowerCase().includes(q)))
  const groups = new Map<string, any[]>()
  for (const s of shown.slice(0, 500)) {
    const g = now - s.updated < 120 ? "Running now" : dayGroup(s.updated)
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g)!.push(s)
  }
  const kids: Kid[] = []
  for (const [g, list] of groups) {
    kids.push(h("h2", { class: "group" }, g))
    for (const s of list)
      kids.push(h("button", { class: "session", onclick: () => openSession(s.agent, s.id) },
        h("span", { class: "swatch", style: { "--c": s.color }, title: s.agentLabel }),
        h("span", { class: "s-main" },
          h("span", { class: "s-title" }, s.title),
          h("span", { class: "s-meta" }, h("span", {}, s.agentLabel), s.cwd ? h("span", { class: "s-dir" }, tilde(s.cwd)) : null)),
        h("span", { class: `s-when ${g === "Running now" ? "live" : ""}` }, g === "Running now" ? "live" : when(s.updated, g))))
  }
  if (!shown.length && !S.loading) kids.push(h("p", { class: "hint" }, S.q ? "No sessions match that search." : "No sessions found yet. Run an agent, then rescan."))
  if (shown.length > 500) kids.push(h("p", { class: "hint" }, `Showing the newest 500 of ${shown.length}. Search to narrow it down.`))
  put(box, ...kids)
}

function setFollow(on: boolean) {
  S.follow = on
  S.pinned = null
  S.followNote = ""
  saveState()
  if (on) void followTick()
  if (S.view === "list") renderList()
  else renderHeader()
}

// ---------------------------------------------------------------- render: run header + turn strip
function renderHeader() {
  const el = byId("head")
  if (!el) return
  const run = S.trace?.run
  const strip = run && run.turns.length > 1 ? turnStrip(run.turns) : null
  const agentChips = S.follow && S.wsAgents.length > 1
    ? h("div", { class: "agent-chips" }, ...S.wsAgents.map((a) => h("button", {
        class: `agent-chip ${S.session?.id === a.sessionId ? "on" : ""}`,
        onclick: () => { S.pinned = a.sessionId; void followTick() },
      }, h("span", { class: `state ${a.state}` }), a.title || a.agent || "agent")))
    : null
  put(el,
    h("div", { class: "head-row" },
      h("button", { class: "icon-btn", title: "All sessions", "aria-label": "Back to all sessions", onclick: () => { S.view = "list"; S.session = null; render(); saveState() } }, icon("back")),
      h("div", { class: "head-title" },
        h("h1", { title: run?.title ?? "" }, run?.title ?? "Loading…"),
        run ? h("p", { class: "head-sub" }, h("span", { class: "swatch", style: { "--c": run.agent.color } }), run.agent.label, run.cwd ? h("span", { class: "s-dir" }, tilde(run.cwd)) : null, run.branch ? h("span", { class: "s-dir" }, run.branch) : null) : null),
      S.live ? h("span", { class: "live-badge", title: "This session is still being written" }, "live") : null,
      S.followAvailable ? h("button", { class: `follow ${S.follow ? "on" : ""}`, title: "Show the agent you're working with in the focused workspace", onclick: () => setFollow(!S.follow) }, icon("follow"), S.follow ? "Following" : "Follow") : null),
    agentChips,
    S.follow && S.followNote ? h("p", { class: "hint" }, S.followNote) : null,
    h("div", { class: "head-line" },
      run ? h("p", { class: "summary" }, run.summary) : null,
      run?.quickHooks || S.showHooks
        ? h("label", { class: "toggle", title: "Hooks that finished in under a quarter second and didn't fail" },
            h("input", { type: "checkbox", role: "switch", checked: S.showHooks || null, onchange: (e: Event) => setHooks((e.target as HTMLInputElement).checked) }),
            `Quick hooks (${run?.quickHooks ?? 0})`)
        : null),
    strip,
    run?.notes.length ? h("p", { class: "caveat" }, run.notes.join(". ") + ".") : null,
    S.loading ? h("p", { class: "hint" }, S.loading) : null,
    S.error ? h("p", { class: "hint bad" }, S.error) : null)
}

async function setHooks(on: boolean) {
  S.showHooks = on
  const open = [...S.kids.keys()]
  for (const id of open) await fetchKids(id)
  renderRun()
}

/** One segment per turn, sized by duration: where the time went, at a glance. */
function turnStrip(turns: RunSpec["turns"]): El {
  const total = turns.reduce((a, t) => a + Math.max(t.dur ?? 0, 0), 0) || 1
  const selTurn = currentTurnId()
  return h("div", { class: "strip", role: "list", "aria-label": "Turns by duration" },
    ...turns.map((t) => {
      const share = Math.max(t.dur ?? 0, 0) / total
      return h("button", {
        class: `seg ${t.failed ? "bad" : ""} ${t.running ? "running" : ""} ${t.id === selTurn ? "on" : ""}`,
        style: { "flex-grow": String(Math.max(share * 1000, 4)) },
        title: `Turn ${t.index} · ${dur(t.dur)}${t.failed ? " · had failures" : ""}\n${t.label}`,
        "aria-label": `Turn ${t.index}, ${dur(t.dur)}`,
        onclick: () => jumpToTurn(t.id),
      })
    }))
}

function currentTurnId(): string | null {
  if (!S.selected) return null
  for (const t of S.trace?.run.turns ?? []) if (t.id === S.selected) return t.id
  const flat = flatRows()
  const i = flat.findIndex((f) => f.row.id === S.selected)
  for (let j = i; j >= 0; j--) if (flat[j]!.row.kind === "turn") return flat[j]!.row.id
  return null
}

async function jumpToTurn(id: string) {
  if (!S.expanded.has(id)) {
    S.expanded.add(id)
    if (!S.kids.has(id)) await fetchKids(id)
  }
  await select(id)
}

// ---------------------------------------------------------------- render: the run (turns → steps)
/** Small lane showing where in its turn a step ran and for how long. */
function lane(f: Flat): El | null {
  const pos = timeFill(f)
  if (!pos) return h("span", { class: "lane empty", "aria-hidden": "true" })
  return h("span", { class: "lane", "aria-hidden": "true" }, h("span", { class: "lane-bar", style: { left: pos["--l"]!, width: pos["--w"]! } }))
}

function timeFill(f: Flat): Record<string, string> | undefined {
  const r = f.row
  if (!f.axis || r.start == null) return undefined
  const [a0, a1] = f.axis
  const span = a1 - a0
  const left = Math.max(0, Math.min(100, ((r.start - a0) / span) * 100))
  const width = Math.max(0.4, Math.min(100 - left, (((r.end ?? r.start) - r.start) / span) * 100))
  return { "--l": `${left}%`, "--w": `${width}%` }
}

function rowEl(f: Flat): El {
  const r = f.row
  if (f.more)
    return h("button", { class: "more-rows", style: { "--d": String(f.depth), "--x": `${f.x}px` }, onclick: async () => { await fetchKids(f.more!.span, f.more!.offset); renderRun() } }, "Show more steps")
  return renderRow(r, {
    depth: f.depth, x: f.x, grouped: f.grouped, selected: S.selected === r.id, expanded: S.expanded.has(r.id),
    lane: r.style === "turn" ? null : lane(f),
    onToggle: () => void toggle(r.id, r.kids),
    onSelect: () => void select(r.id),
  })
}

function renderRun() {
  const el = byId("run")
  if (!el || !S.trace) {
    put(el, S.loading ? h("p", { class: "hint" }, S.loading) : null)
    return
  }
  const split = byId("split")!
  const narrow = split.clientWidth < 760
  split.classList.toggle("narrow", narrow)
  split.classList.toggle("show-detail", narrow && S.showDetailNarrow)
  const scroll = el.scrollTop
  const flat = flatRows().filter((f) => f.row.kind !== "session")
  put(el, ...flat.map(rowEl))
  el.scrollTop = scroll
  const strip = document.querySelector(".strip")
  if (strip) strip.replaceWith(turnStrip(S.trace.run.turns))
}

function scrollSelectedIntoView() {
  requestAnimationFrame(() => document.querySelector(".run [aria-selected='true']")?.scrollIntoView({ block: "nearest" }))
}

// ---------------------------------------------------------------- render: detail
const images = new Map<string, string>()
async function loadImage(key: string, img: HTMLImageElement, cap: El) {
  if (!S.session) return
  try {
    let url = images.get(key)
    if (!url) {
      let b64 = "", offset = 0, mime = "image/png"
      for (;;) {
        const r = await req("trace.image", { ...S.session, key, offset })
        mime = r.mime
        b64 += r.chunk
        offset += r.chunk.length
        if (offset >= r.total || !r.chunk.length) break
      }
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      url = URL.createObjectURL(new Blob([bytes], { type: mime }))
      images.set(key, url)
    }
    img.src = url
    img.addEventListener("load", () => (cap.textContent = `${img.naturalWidth} × ${img.naturalHeight}. Click to enlarge.`), { once: true })
  } catch (e: any) {
    cap.textContent = `This image couldn't be loaded (${e.message ?? e}).`
  }
}

/** What the DOM surface asks of this host: actions, image bytes, and Pierre for diffs. */
const ctx: DomCtx = {
  act(a: Action) {
    if (a.do === "select") void select(a.span)
    else if (a.do === "expand") {
      S.full = true
      S.detailKey = ""
      void loadDetail()
    }
  },
  image: (asset, img, cap) => void loadImage(asset, img, cap),
  diff(host, b) {
    const named = b.patch.match(/^\+\+\+ (?:b\/)?(.+)$/m)?.[1]?.trim()
    pierreDiff(host, b.patch, { name: b.path || named || "file", lang: b.lang, numbers: b.lineNumbers })
    return true
  },
}

function setTab(t: "preview" | "json") {
  S.tab = t
  S.detailKey = ""
  void loadDetail()
}

function renderDetail() {
  const el = byId("detail")
  if (!el) return
  const d = S.detail
  releaseDiffs()
  if (!S.selected) return put(el, h("p", { class: "hint" }, "Pick a step to see what went in and what came out."))
  if (d && "error" in d) return put(el, h("p", { class: "hint bad" }, d.error))
  if (!d || d.spec.span.id !== S.selected) return put(el, h("p", { class: "hint" }, "Loading…"))
  const keepScroll = el.dataset.for === S.selected ? el.scrollTop : 0
  el.dataset.for = S.selected
  const back = h("button", { class: "icon-btn d-back", "aria-label": "Back to the run", onclick: () => { S.showDetailNarrow = false; renderRun(); saveState() } }, icon("back"))
  const tabs = h("div", { class: "seg-ctl", role: "tablist" },
    h("button", { role: "tab", "aria-selected": S.tab === "preview" ? "true" : "false", onclick: () => setTab("preview") }, "Readable"),
    h("button", { role: "tab", "aria-selected": S.tab === "json" ? "true" : "false", onclick: () => setTab("json") }, "Raw"))
  put(el, renderDetailHead(d.spec, [tabs], back), ...renderDetailBody(d.spec, ctx))
  el.scrollTop = keepScroll
}

// ---------------------------------------------------------------- keyboard
document.addEventListener("keydown", (e) => {
  if (S.view !== "run" || (e.target as El)?.tagName === "INPUT" || document.querySelector(".lightbox")) return
  const rows = flatRows().filter((f) => !f.more && f.row.kind !== "session")
  const i = rows.findIndex((f) => f.row.id === S.selected)
  const cur = rows[i]?.row
  if (e.key === "ArrowDown" || e.key === "j") rows[i + 1] && void select(rows[i + 1]!.row.id)
  else if (e.key === "ArrowUp" || e.key === "k") rows[i - 1] && void select(rows[i - 1]!.row.id)
  else if ((e.key === "ArrowRight" || e.key === "l") && cur?.kids && !S.expanded.has(cur.id)) void toggle(cur.id, cur.kids)
  else if ((e.key === "ArrowLeft" || e.key === "h") && cur) {
    if (S.expanded.has(cur.id) && cur.kids) void toggle(cur.id, cur.kids)
    else for (let j = i - 1; j >= 0; j--) if (rows[j]!.depth < rows[i]!.depth || (rows[i]!.depth === 0 && rows[j]!.row.kind === "turn" && cur.kind !== "turn")) { void select(rows[j]!.row.id); break }
  } else if (e.key === "Enter" && cur) void toggle(cur.id, cur.kids)
  else if (e.key === "Escape") {
    if (S.showDetailNarrow) {
      S.showDetailNarrow = false
      renderRun()
    } else {
      S.view = "list"
      render()
    }
    saveState()
  } else return
  e.preventDefault()
})

// ---------------------------------------------------------------- boot
let resizeRaf = 0
new ResizeObserver(() => {
  cancelAnimationFrame(resizeRaf)
  resizeRaf = requestAnimationFrame(() => S.view === "run" && renderRun())
}).observe(document.documentElement)

async function applyTypography() {
  try {
    if (!orca.host.has("editor.readTypography")) return
    const t = await orca.host.call("editor.readTypography", {})
    if (t?.cssFontFamily) document.documentElement.style.setProperty("--code-font", t.cssFontFamily)
    if (t?.fontSize) document.documentElement.style.setProperty("--code-size", `${Math.max(11, Math.min(15, t.fontSize - 1))}px`)
  } catch {}
}

setupFollow()
void applyTypography()
orca.on("editor.typography.changed", () => void applyTypography())
render()
void (async () => {
  await loadSessions()
  try {
    const st = await req("ui.state.get")
    S.follow = !!st?.follow && S.followAvailable
    if (S.follow) await followTick()
    if (S.view === "list" && st?.session && S.sessions.some((s) => s.agent === st.session.agent && s.id === st.session.id)) {
      await openSession(st.session.agent, st.session.id, st.selected)
      // narrow panels reopen on the step you were reading
      if (st.detail && S.session && S.selected) (S.showDetailNarrow = true), renderRun()
    }
    else if (S.view === "list") renderList()
  } catch {}
})()
