/**
 * atrace panel for Orca. Sessions → a run (turns → steps: what the model said + the tools it ran) → detail.
 * Runs in Orca's isolated panel frame; data comes from the plugin worker (orca.plugin.request).
 * Transcript text is only ever inserted as text, or through highlight.js (which escapes it).
 */
import hljs from "highlight.js/lib/common"
import { pickFollow } from "./follow"
import { pierreDiff, releaseDiffs } from "./pierre"

declare const orca: {
  plugin: { request(name: string, input?: unknown, opts?: { timeoutMs?: number }): Promise<any> }
  host: { call(method: string, params?: unknown): Promise<any>; has(method: string): boolean }
  on(event: string, handler: (p: any) => void): unknown
}

// ---------------------------------------------------------------- dom helpers
type El = HTMLElement
type Kid = Node | string | null | undefined | false
function h(tag: string, attrs: Record<string, any> = {}, ...kids: Kid[]): El {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue
    if (k === "class") el.className = v
    else if (k === "style" && typeof v === "object") for (const [p, val] of Object.entries(v)) el.style.setProperty(p, String(val))
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v)
    else el.setAttribute(k, v === true ? "" : String(v))
  }
  for (const c of kids) if (c != null && c !== false) el.append(typeof c === "string" ? document.createTextNode(c) : c)
  return el
}
function put(el: El | null, ...kids: Kid[]) {
  el?.replaceChildren(...(kids.filter((k) => k != null && k !== false) as (Node | string)[]))
}
const byId = (id: string) => document.getElementById(id)

// static icon paths (24×24, stroked); never built from transcript data
const ICON: Record<string, string> = {
  back: "M15 18l-6-6 6-6",
  model: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z",
  shell: "M4 17l6-5-6-5M12 19h8",
  read: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 13h8M8 17h5",
  edit: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3",
  web: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18",
  agent: "M12 8V4M8 4h8M5 8h14v11H5zM9 13h.01M15 13h.01M9 17h6",
  plan: "M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2",
  other: "M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z",
  user: "M20 21a8 8 0 0 0-16 0M12 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10z",
  event: "M12 12h.01",
  hook: "M13 2L4 14h7l-1 8 9-12h-7z",
  chevron: "M9 6l6 6-6 6",
  follow: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  refresh: "M21 12a9 9 0 1 1-2.6-6.4M21 4v5h-5",
}
function icon(name: string, cls = ""): El {
  const span = h("span", { class: `ic ${cls}`, "aria-hidden": "true" })
  span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ICON[name] ?? ICON.other}"/></svg>`
  return span
}

// ---------------------------------------------------------------- formatting
function dur(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return ""
  if (sec < 1) return `${Math.round(sec * 1000)}ms`
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${String(Math.floor(sec % 60)).padStart(2, "0")}s`
  return `${Math.floor(sec / 3600)}h ${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}m`
}
const num = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
const plural = (n: number, one: string, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`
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
const clock = (ts: number | null) => (ts == null ? "" : new Date(ts * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }))

async function req(name: string, input?: unknown, timeoutMs = 60000): Promise<any> {
  return orca.plugin.request(name, input, { timeoutMs })
}

// ---------------------------------------------------------------- state
interface Row {
  id: string; kind: string; name: string; start: number | null; end: number | null; dur: number | null
  error: boolean; open: boolean; kids: number; model?: string; tool?: string; calls?: string[]; tokIn?: number; tokOut?: number
  timing?: string; say?: string; sayIsThinking?: boolean; subagent?: boolean; llm?: string; cat?: string; label?: string; exit?: number
  diff?: { add: number; del: number }; index?: number; prompt?: string; steps?: number; tools?: number; errors?: number
}

const S = {
  view: "list" as "list" | "run",
  sessions: [] as any[],
  agents: [] as any[],
  agentFilter: "",
  q: "",
  session: null as null | { agent: string; id: string },
  trace: null as any,
  kids: new Map<string, { rows: Row[]; total: number }>(),
  expanded: new Set<string>(),
  selected: null as string | null,
  tab: "preview" as "preview" | "json",
  full: false,
  detail: null as any,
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
    S.trace = await req("trace.open", S.session, 120000)
    S.version = S.trace.version
    S.live = Date.now() / 1000 - S.trace.lastWrite < 120
    const root = S.trace.root.id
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
    const d = await req("trace.detail", { ...S.session, span: S.selected, tab: S.tab, full: S.full })
    if (S.detailKey !== key) return
    // live sessions refetch on every write: keep the drawn detail (diffs, scroll) when this step didn't change
    const same = S.detail && !S.detail.error && JSON.stringify(S.detail) === JSON.stringify(d)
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
      S.trace = await req("trace.open", S.session)
      for (const id of [...S.kids.keys()]) if (id === S.trace.root.id || S.expanded.has(id)) await fetchKids(id)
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
    if (k.rows.length < k.total) out.push({ row: { id: `${span}:more`, kind: "more", name: "", start: null, end: null, dur: null, error: false, open: false, kids: 0 }, depth, x, axis: null, grouped: false, more: { span, offset: k.rows.length } })
  }
  rec(S.trace.root.id, 0, 0, null)
  return out
}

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
  const t = S.trace
  const m = t?.meta
  const st = t?.stats
  const summary = st
    ? [
        `${plural(st.llm, "model call")} and ${plural(st.tool, "tool call")}${st.agent ? `, ${plural(st.agent, "subagent")}` : ""}${t.root.dur ? ` over ${dur(t.root.dur)}` : ""}`,
        st.tokIn || st.tokOut ? `${num(st.tokIn)} tokens in, ${num(st.tokOut)} out` : "",
        st.errors ? plural(st.errors, "failure") : "",
      ].filter(Boolean).join(". ") + "."
    : ""
  const strip = t?.turns?.length > 1 ? turnStrip(t.turns) : null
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
        h("h1", { title: m?.title ?? "" }, m?.title ?? "Loading…"),
        m ? h("p", { class: "head-sub" }, h("span", { class: "swatch", style: { "--c": agentColor(m.agent) } }), agentName(m.agent), m.cwd ? h("span", { class: "s-dir" }, tilde(m.cwd)) : null, m.branch ? h("span", { class: "s-dir" }, m.branch) : null) : null),
      S.live ? h("span", { class: "live-badge", title: "This session is still being written" }, "live") : null,
      S.followAvailable ? h("button", { class: `follow ${S.follow ? "on" : ""}`, title: "Show the agent you're working with in the focused workspace", onclick: () => setFollow(!S.follow) }, icon("follow"), S.follow ? "Following" : "Follow") : null),
    agentChips,
    S.follow && S.followNote ? h("p", { class: "hint" }, S.followNote) : null,
    h("div", { class: "head-line" },
      summary ? h("p", { class: "summary" }, summary) : null,
      st?.quickHooks || S.showHooks
        ? h("label", { class: "toggle", title: "Hooks that finished in under a quarter second and didn't fail" },
            h("input", { type: "checkbox", role: "switch", checked: S.showHooks || null, onchange: (e: Event) => setHooks((e.target as HTMLInputElement).checked) }),
            `Quick hooks (${st?.quickHooks ?? 0})`)
        : null),
    strip,
    m?.notes?.length ? h("p", { class: "caveat" }, m.notes.map((x: string) => x.charAt(0).toUpperCase() + x.slice(1).replace(/\.$/, "")).join(". ") + ".") : null,
    S.loading ? h("p", { class: "hint" }, S.loading) : null,
    S.error ? h("p", { class: "hint bad" }, S.error) : null)
}

function agentColor(id: string) {
  return S.agents.find((a) => a.id === id)?.color ?? "var(--muted)"
}
function agentName(id: string) {
  return S.agents.find((a) => a.id === id)?.label ?? id
}

async function setHooks(on: boolean) {
  S.showHooks = on
  const open = [...S.kids.keys()]
  for (const id of open) await fetchKids(id)
  renderRun()
}

/** One segment per turn, sized by duration: where the time went, at a glance. */
function turnStrip(turns: any[]): El {
  const total = turns.reduce((a, t) => a + Math.max(t.dur ?? 0, 0), 0) || 1
  const selTurn = currentTurnId()
  return h("div", { class: "strip", role: "list", "aria-label": "Turns by duration" },
    ...turns.map((t) => {
      const share = Math.max(t.dur ?? 0, 0) / total
      return h("button", {
        class: `seg ${t.errors ? "bad" : ""} ${t.open ? "running" : ""} ${t.id === selTurn ? "on" : ""}`,
        style: { "flex-grow": String(Math.max(share * 1000, 4)) },
        title: `Turn ${t.index} · ${dur(t.dur)}${t.errors ? ` · ${plural(t.errors, "failure")}` : ""}\n${t.label}`,
        "aria-label": `Turn ${t.index}, ${dur(t.dur)}`,
        onclick: () => jumpToTurn(t.id),
      })
    }))
}

function currentTurnId(): string | null {
  if (!S.selected) return null
  for (const t of S.trace?.turns ?? []) if (t.id === S.selected) return t.id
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

function statusMark(r: Row): El | null {
  if (r.open) return h("span", { class: "mark running", title: "Still running" }, "running")
  if (r.error) return h("span", { class: "mark bad", title: "Failed" }, r.exit != null && r.exit !== 0 ? `exit ${r.exit}` : "failed")
  return null
}

function rowEl(f: Flat): El {
  const r = f.row
  const pad = { "--d": String(f.depth), "--x": `${f.x}px` }
  const sel = S.selected === r.id
  const common = { "data-id": r.id, role: "treeitem", "aria-selected": sel ? "true" : "false" }
  const caret = r.kids
    ? h("button", { class: `caret ${S.expanded.has(r.id) ? "open" : ""}`, "aria-label": S.expanded.has(r.id) ? "Collapse" : "Expand", onclick: (e: Event) => { e.stopPropagation(); void toggle(r.id, r.kids) } }, icon("chevron"))
    : h("span", { class: "caret-space" })

  if (f.more)
    return h("button", { class: "more-rows", style: pad, onclick: async () => { await fetchKids(f.more!.span, f.more!.offset); renderRun() } }, "Show more steps")

  if (r.kind === "turn") {
    const el = h("div", { ...common, class: `turn ${sel ? "sel" : ""} ${r.error || r.errors ? "has-bad" : ""}`, style: pad },
      caret,
      h("div", { class: "turn-main" },
        h("div", { class: "turn-line" }, h("span", { class: "turn-n" }, `Turn ${r.index}`), h("span", { class: "turn-stats" }, `${plural(r.steps ?? 0, "call")}, ${plural(r.tools ?? 0, "tool")}`), h("span", { class: "t-dur" }, dur(r.dur))),
        h("p", { class: "turn-prompt" }, r.prompt || r.name)))
    el.addEventListener("click", () => void select(r.id))
    return el
  }

  let lead: El, body: El
  const cls = [r.kind, sel ? "sel" : "", r.error ? "bad" : "", f.grouped ? "grouped" : ""]
  if (r.kind === "llm") {
    lead = icon("model", "k-model")
    body = h("span", { class: `say ${r.sayIsThinking ? "thinking" : ""} ${r.say ? "" : "quiet"}` }, r.say ?? `Model call${r.model ? ` (${r.model.split("/").pop()})` : ""}`)
  } else if (r.kind === "tool" || r.kind === "server") {
    lead = icon(r.cat ?? "other", `k-${r.cat ?? "other"}`)
    body = h("span", { class: "act" }, h("b", {}, r.tool ?? "tool"), r.subagent ? h("span", { class: "sub-tag" }, "subagent") : null, r.label ? h("span", { class: "act-label" }, r.label) : null,
      r.diff ? h("span", { class: "diffstat" }, h("span", { class: "add" }, `+${r.diff.add}`), h("span", { class: "del" }, `−${r.diff.del}`)) : null)
  } else if (r.kind === "agent") {
    lead = icon("agent", "k-agent")
    body = h("span", { class: "act" }, h("b", {}, "Subagent"), h("span", { class: "act-label" }, r.name))
  } else if (r.kind === "hook") {
    lead = icon("hook", "k-hook")
    body = h("span", { class: "act quiet" }, r.name.replace(/^hook · /, "Hook: "))
  } else {
    lead = icon(/^(human|user|message)/.test(r.name) ? "user" : "event", "k-event")
    const [label, ...rest] = r.name.split(" · ")
    body = h("span", { class: "event-text" }, h("span", { class: "quiet" }, eventLabel(label ?? "")), " ", rest.join(" · "))
  }
  const el = h("div", { ...common, class: `step ${cls.join(" ")}`, style: pad },
    caret, lead, body, statusMark(r), lane(f), h("span", { class: "t-dur" }, dur(r.dur)))
  el.addEventListener("click", () => void select(r.id))
  return el
}

function eventLabel(l: string): string {
  if (/^(human|user)$/.test(l)) return "You:"
  if (l === "interrupt") return "Interrupted:"
  if (l === "injected") return "Injected:"
  if (l === "compaction" || l === "compact_boundary") return "Context compacted:"
  return l.charAt(0).toUpperCase() + l.slice(1) + ":"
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
  if (strip) strip.replaceWith(turnStrip(S.trace.turns))
}

function scrollSelectedIntoView() {
  requestAnimationFrame(() => document.querySelector(".run [aria-selected='true']")?.scrollIntoView({ block: "nearest" }))
}

// ---------------------------------------------------------------- render: detail
const HL: Record<string, string> = { typescriptreact: "typescript", zig: "plaintext" }
function codeEl(text: string, lang?: string): El {
  const code = h("code", {})
  const l = lang ? HL[lang] ?? lang : undefined
  if (l && hljs.getLanguage(l) && text.length < 400_000) code.innerHTML = hljs.highlight(text, { language: l, ignoreIllegals: true }).value
  else code.textContent = text
  return code
}

function codeBlock(b: any): El {
  const lines = String(b.text).split("\n")
  const gutter = b.numbers
    ? h("span", { class: "gutter", "aria-hidden": "true" }, lines.map((_, i) => String(i + 1 + (b.offset ?? 0))).join("\n"))
    : b.label === "$" ? h("span", { class: "gutter prompt", "aria-hidden": "true" }, "$") : null
  return h("pre", { class: `code ${b.wrap ? "wrap" : ""} ${b.tone === "error" ? "bad" : ""}` }, gutter, b.tone === "error" ? h("code", {}, b.text) : codeEl(b.text, b.ft ?? b.lang))
}

/** Diffs render with @pierre/diffs; the plain renderer below is the fallback if a patch won't parse. */
function diffBlock(b: any): El {
  const host = h("div", { class: "pierre" })
  const text = String(b.diff)
  const named = text.match(/^\+\+\+ (?:b\/)?(.+)$/m)?.[1]?.trim()
  try {
    pierreDiff(host, text, { name: named || (b.ft ? `file.${b.ft}` : "file"), numbers: !!b.numbers })
    return host
  } catch (e) {
    console.warn("atrace: @pierre/diffs couldn't render this diff; using the plain view", e)
    return diffBlockPlain(b)
  }
}

function diffBlockPlain(b: any): El {
  const lang = HL[b.ft ?? b.lang ?? ""] ?? b.ft ?? b.lang
  const out = h("div", { class: "diff", role: "table" })
  let o = 0, n = 0
  for (const line of String(b.diff).split("\n")) {
    if (/^(---|\+\+\+|diff |index )/.test(line)) continue
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (m) {
      o = Number(m[1]); n = Number(m[2])
      if (out.childElementCount) out.append(h("div", { class: "d-gap" }, "⋯"))
      continue
    }
    if (!line) continue
    const sign = line[0]
    const text = line.slice(1)
    const kind = sign === "+" ? "d-add" : sign === "-" ? "d-del" : "d-same"
    const ln = b.numbers ? (sign === "+" ? n++ : sign === "-" ? o++ : (o++, n++)) : ""
    out.append(h("div", { class: `d-line ${kind}` }, h("span", { class: "d-num" }, String(ln)), h("span", { class: "d-sign" }, sign === " " ? "" : sign === "-" ? "−" : "+"), codeEl(text, lang)))
  }
  return out
}

/** Minimal markdown: always text nodes; fences, headings, lists, quotes, inline code/bold/italic. */
function md(src: string): El {
  const root = h("div", { class: "md" })
  const lines = src.replace(/\r/g, "").split("\n")
  const inline = (s: string): Node[] => {
    const out: Node[] = []
    let last = 0
    for (const m of s.matchAll(/(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<![*\w])\*[^*\n]+\*(?!\w))/g)) {
      if (m.index! > last) out.push(document.createTextNode(s.slice(last, m.index)))
      const t = m[0]
      out.push(t.startsWith("`") ? h("code", { class: "icode" }, t.slice(1, -1)) : t.startsWith("**") ? h("strong", {}, ...inline(t.slice(2, -2))) : h("em", {}, ...inline(t.slice(1, -1))))
      last = m.index! + t.length
    }
    if (last < s.length) out.push(document.createTextNode(s.slice(last)))
    return out
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const fence = line.match(/^\s*```([\w+-]*)\s*$/)
    if (fence) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) body.push(lines[i++]!)
      i++
      root.append(h("pre", { class: "code" }, codeEl(body.join("\n"), fence[1] || undefined)))
    } else if (/^#{1,6}\s/.test(line)) {
      root.append(h("h4", {}, ...inline(line.replace(/^#{1,6}\s+/, ""))))
      i++
    } else if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const list = h(/^\s*\d+\./.test(line) ? "ol" : "ul", {})
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i]!)) list.append(h("li", {}, ...inline(lines[i++]!.replace(/^\s*([-*+]|\d+\.)\s+/, ""))))
      root.append(list)
    } else if (/^\s*>/.test(line)) {
      const q: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i]!)) q.push(lines[i++]!.replace(/^\s*>\s?/, ""))
      root.append(h("blockquote", {}, ...inline(q.join("\n"))))
    } else if (!line.trim()) i++
    else {
      const para: string[] = []
      while (i < lines.length && lines[i]!.trim() && !/^\s*(```|#{1,6}\s|[-*+]\s|\d+\.\s|>)/.test(lines[i]!)) para.push(lines[i++]!)
      root.append(h("p", {}, ...inline(para.join("\n"))))
    }
  }
  return root
}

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

function lightbox(src: string) {
  const close = () => box.remove()
  const box = h("div", { class: "lightbox", role: "dialog", "aria-label": "Image", onclick: close }, h("img", { src, alt: "" }))
  document.addEventListener("keydown", function esc(e) { if (e.key === "Escape") { close(); document.removeEventListener("keydown", esc) } })
  document.body.append(box)
}

function block(b: any): El | null {
  switch (b.k) {
    case "md": return h("div", { class: b.muted ? "muted" : "" }, md(b.text))
    case "text": return h("p", { class: `plain ${b.italic ? "it" : ""} ${b.fg === "muted" ? "muted" : ""}` }, b.text)
    case "role": return h("h4", { class: `sub ${b.error ? "bad" : ""}` }, b.role.charAt(0).toUpperCase() + b.role.slice(1), b.name ? h("span", { class: "muted" }, ` ${b.name}`) : null)
    case "code": return codeBlock(b)
    case "diff": return diffBlock(b)
    case "kv": return h("dl", { class: "facts" }, ...b.rows.flatMap(([k, v, c]: [string, string, string?]) => [h("dt", {}, k), h("dd", { class: c ? `c-${c}` : "" }, v)]))
    case "image": {
      const cap = h("p", { class: "cap" }, `${b.mime}, ${Math.round(b.bytes / 1024)} KB`)
      const img = h("img", { class: "img", alt: "Image from the transcript" }) as HTMLImageElement
      img.addEventListener("click", () => img.src && lightbox(img.src))
      void loadImage(b.key, img, cap)
      return h("figure", { class: "image" }, img, cap)
    }
    case "todo": return h("ul", { class: "todo" }, ...b.items.map((t: any) => {
      const done = /complete|done/i.test(t.status), doing = /progress|active/i.test(t.status)
      return h("li", { class: done ? "done" : doing ? "doing" : "" }, h("span", { class: "box", "aria-hidden": "true" }), t.text)
    }))
    case "calls": return h("ul", { class: "calls" }, ...b.items.map((c: any) =>
      h("li", {}, h("button", { class: `call ${c.error ? "bad" : ""}`, disabled: !c.id || null, onclick: () => c.id && void select(c.id) },
        h("b", {}, c.name), c.summary ? h("span", { class: "muted" }, c.summary) : null))))
    case "more": return h("button", { class: "link", onclick: () => { S.full = true; S.detailKey = ""; void loadDetail() } }, b.text.replace(/ — o to expand/, ". Show all."))
  }
  return null
}

const SECTION_FOR_INPUT: Record<string, string> = { shell: "Command", read: "File", edit: "Change", search: "Search", web: "Request", agent: "Task", plan: "Plan", other: "Arguments" }

/** Split a card's blocks at role headings: [{ role, name, blocks }] */
function groups(blocks: any[]) {
  const out: { role: string; name?: string; error?: boolean; blocks: any[] }[] = []
  for (const b of blocks) {
    if (b.k === "role") out.push({ role: b.role, name: b.name, error: b.error, blocks: [] })
    else {
      if (!out.length) out.push({ role: "", blocks: [] })
      out[out.length - 1]!.blocks.push(b)
    }
  }
  return out
}

const INJECTED = "system-reminder|local-command-caveat|local-command-stdout|environment_context|user_instructions|codex_internal_context"
const PROMPT_PART = new RegExp(`<(pasted_content|${INJECTED})\\b[^>]*>([\\s\\S]*?)(?:<\\/\\1\\b[^>]*>|$)`, "g") // unclosed when the text was cut short

/** A prompt as the person wrote it: slash commands as commands, pasted text and agent-added context folded away. */
function promptView(text: string): El[] {
  const name = text.match(/<command-name>([\s\S]*?)<\/command-name>/)
  if (name) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? ""
    return [h("p", { class: "cmd" }, h("code", { class: "icode" }, name[1]!.trim()), args ? ` ${args}` : "")]
  }
  const out: El[] = []
  let last = 0
  const words = (s: string) => s.trim() && out.push(md(s.trim()))
  for (const m of text.matchAll(PROMPT_PART)) {
    words(text.slice(last, m.index))
    const inner = m[2]!.trim()
    const lines = inner.split("\n").length
    const pasted = m[1] === "pasted_content"
    out.push(h("details", { class: "ctx fold" },
      h("summary", {}, pasted ? `Pasted text, ${lines} ${lines === 1 ? "line" : "lines"}` : `Added by the agent (${m[1]!.replace(/[_-]/g, " ")})`),
      h("div", { class: "fold-body" }, pasted ? md(inner) : h("pre", { class: "code wrap" }, inner))))
    last = m.index! + m[0].length
  }
  words(text.slice(last))
  return out.length ? out : [h("p", { class: "muted" }, "(empty)")]
}

function section(title: string, kids: Kid[], opts: { tone?: string; collapsible?: boolean; open?: boolean; note?: string } = {}): El {
  const body = h("div", { class: "sec-body" }, ...kids)
  if (opts.collapsible) {
    const d = h("details", { class: `sec ${opts.tone ?? ""}`, open: opts.open || null }, h("summary", {}, title, opts.note ? h("span", { class: "muted" }, ` ${opts.note}`) : null), body)
    return d
  }
  return h("section", { class: `sec ${opts.tone ?? ""}` }, h("h3", {}, title, opts.note ? h("span", { class: "muted" }, ` ${opts.note}`) : null), body)
}

function detailSections(d: any): El[] {
  const n: Row = d.node
  const cards: any[] = d.cards
  const out: El[] = []
  if (S.tab === "json") return [h("section", { class: "sec" }, codeBlock({ text: cards[0]?.blocks?.[0]?.text ?? "", lang: "json" }))]

  if (n.kind === "llm") {
    const input = cards.find((c) => c.title === "Input")
    const output = cards.find((c) => c.title === "Output")
    const meta = cards.find((c) => c.title === "Metadata")
    for (const g of groups(output?.blocks ?? [])) {
      const kids = g.role === "reasoning" ? g.blocks.map((b: any) => (b.k === "text" ? h("div", { class: "reasoning" }, md(String(b.text ?? ""))) : block(b))) : g.blocks.map(block)
      if (g.role === "reasoning") {
        const len = g.blocks.reduce((a, b) => a + String(b.text ?? "").length, 0)
        out.push(section("Reasoning", kids, { collapsible: true, open: len < 700 }))
      } else if (g.role === "assistant") out.push(section("Response", kids))
      else if (g.role === "tool calls") out.push(section("Tool calls", kids, { note: "click one to open it" }))
      else if (g.role === "error") out.push(section("Error", kids, { tone: "bad" }))
      else out.push(section(g.role || "Output", kids))
    }
    const ctx = groups(input?.blocks ?? [])
    if (ctx.length) {
      const items = ctx.map((g) => {
        const title = g.role === "user" ? "Your prompt" : g.role === "tool" ? (g.name ?? "Tool result") : `${g.role.charAt(0).toUpperCase()}${g.role.slice(1)}${g.name ? ` ${g.name}` : ""}`
        return h("details", { class: `ctx ${g.error ? "bad" : ""}`, open: (g.role === "user" && ctx.length === 1) || null }, h("summary", {}, title), h("div", { class: "sec-body" }, ...g.blocks.map(block)))
      })
      out.push(section("What it received", items, { note: ctx.length > 1 ? `${ctx.length} items` : undefined }))
    }
    if (meta) out.push(section("Details", meta.blocks.map(block), { collapsible: true }))
    return out
  }

  if (n.kind === "tool" || n.kind === "server") {
    for (const c of cards) {
      if (c.title.startsWith("Input")) {
        const hasDiff = c.blocks.some((b: any) => b.k === "diff")
        out.push(section(hasDiff ? "Change" : SECTION_FOR_INPUT[n.cat ?? "other"] ?? "Arguments", c.blocks.map(block)))
      } else if (c.title.startsWith("Output")) out.push(section(c.tone === "error" ? "Failed" : "Output", c.blocks.map(block), { tone: c.tone === "error" ? "bad" : "" }))
      else if (c.title === "Metadata") out.push(section("Details", c.blocks.map(block), { collapsible: true }))
    }
    return out
  }

  if (n.kind === "turn" || n.kind === "agent" || n.kind === "session") {
    for (const c of cards) {
      if (c.title === "Input") out.push(section(n.kind === "agent" ? "Task it was given" : "Prompt", groups(c.blocks).flatMap((g) => g.blocks.flatMap((b: any) => (b.k === "md" || b.k === "text" ? promptView(String(b.text ?? "")) : [block(b)])))))
      else if (c.title === "Output") out.push(section(n.kind === "agent" ? "What it reported" : "Final response", groups(c.blocks).flatMap((g) => g.blocks.map(block))))
    }
    if (d.breakdown) out.push(section("Where the time went", [timeBreakdown(d.breakdown)]))
    const meta = cards.find((c) => c.title === "Metadata")
    if (meta) out.push(section("Details", meta.blocks.map(block), { collapsible: true }))
    return out
  }
  for (const c of cards) out.push(section(c.title === "Content" ? "Message" : c.title, c.blocks.map(block)))
  return out
}

function timeBreakdown(b: any): El {
  const rows: { label: string; total: number; n: number; err?: number; kind: string }[] = [
    { label: "Model", total: b.llmTime, n: b.llm, kind: "model" },
    ...b.byTool.map((t: any) => ({ label: t.name, total: t.total, n: t.n, err: t.err, kind: "tool" })),
  ].filter((r) => r.n)
  const max = Math.max(0.001, ...rows.map((r) => r.total))
  return h("div", { class: "breakdown" },
    h("p", { class: "muted small" }, "Summed time per kind of work. Calls can overlap, so this can exceed the wall time of " + (dur(b.wall) || "—") + "."),
    ...rows.slice(0, 10).map((r) => h("div", { class: `bd-row ${r.kind}` },
      h("span", { class: "bd-label" }, r.label, h("span", { class: "muted" }, ` ×${r.n}`), r.err ? h("span", { class: "bad-text" }, ` ${r.err} failed`) : null),
      h("span", { class: "bd-bar" }, h("span", { style: { width: `${(r.total / max) * 100}%` } })),
      h("span", { class: "bd-val" }, dur(r.total)))))
}

function detailHead(d: any): El {
  const n: Row = d.node
  const facts: [string, string, string?][] = []
  if (n.dur != null) facts.push(["Took", dur(n.dur) || "0ms"])
  if (d.offset != null) facts.push(["Started", `${dur(d.offset) || "0ms"} into turn ${d.turnIndex}`])
  else if (n.start) facts.push(["Started", clock(n.start)])
  if (n.kind === "llm") {
    if (n.tokIn || n.tokOut) facts.push(["Tokens", `${num(n.tokIn ?? 0)} in, ${num(n.tokOut ?? 0)} out`])
    if (n.model) facts.push(["Model", n.model.split("/").pop()!])
    if (n.timing !== "exact") facts.push(["Timing", "estimated", "warn"])
  }
  if (n.exit != null) facts.push(["Exit code", String(n.exit), n.exit ? "bad" : "ok"])
  if (n.diff) facts.push(["Lines", `+${n.diff.add} −${n.diff.del}`])
  if (n.kind === "turn" || n.kind === "agent") facts.push(["Work", `${plural(n.steps ?? 0, "model call")}, ${plural(n.tools ?? 0, "tool call")}`])
  if (n.open) facts.push(["Status", "still running", "warn"])
  if (n.error) facts.push(["Status", "failed", "bad"])
  const [title, sub] = detailTitle(n)
  return h("div", { class: "d-head" },
    h("button", { class: "icon-btn d-back", "aria-label": "Back to the run", onclick: () => { S.showDetailNarrow = false; renderRun(); saveState() } }, icon("back")),
    h("div", { class: "d-titles" }, h("h2", {}, title), sub ? h("p", { class: "d-sub" }, sub) : null),
    h("div", { class: "seg-ctl", role: "tablist" },
      h("button", { role: "tab", "aria-selected": S.tab === "preview" ? "true" : "false", onclick: () => setTab("preview") }, "Readable"),
      h("button", { role: "tab", "aria-selected": S.tab === "json" ? "true" : "false", onclick: () => setTab("json") }, "Raw")),
    h("dl", { class: "head-facts" }, ...facts.map(([k, v, c]) => h("div", {}, h("dt", {}, k), h("dd", { class: c ? `c-${c}` : "" }, v)))))
}

function detailTitle(n: Row): [string, string] {
  if (n.kind === "llm") return ["Model call", n.say ? (n.sayIsThinking ? "Thinking" : "") : ""]
  if (n.kind === "tool" || n.kind === "server") return [n.tool ?? "Tool call", n.label ?? ""]
  if (n.kind === "turn") return [`Turn ${n.index}`, ""]
  if (n.kind === "agent") return ["Subagent", n.name]
  if (n.kind === "session") return ["Whole session", ""]
  if (n.kind === "hook") return ["Hook", n.name.replace(/^hook · /, "")]
  return [eventLabel(n.name.split(" · ")[0] ?? "").replace(/:$/, ""), ""]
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
  if (!d || d.node?.id !== S.selected) return put(el, h("p", { class: "hint" }, "Loading…"))
  if (d.error) return put(el, h("p", { class: "hint bad" }, d.error))
  const keepScroll = el.dataset.for === S.selected ? el.scrollTop : 0
  el.dataset.for = S.selected
  put(el, detailHead(d), ...detailSections(d))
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
