/**
 * atrace panel for Orca: session list → trace tree (with waterfall) → observation detail.
 * Runs in Orca's isolated panel frame; all data comes from the plugin worker via orca.plugin.request.
 * Every piece of transcript text is inserted as text (or via highlight.js, which escapes it).
 */
import hljs from "highlight.js/lib/common"

declare const orca: {
  plugin: { request(name: string, input?: unknown, opts?: { timeoutMs?: number }): Promise<any> }
  on(event: string, handler: (p: any) => void): unknown
}

// ------------------------------------------------------------------ helpers
type El = HTMLElement
function h(tag: string, attrs: Record<string, any> = {}, ...kids: (Node | string | null | undefined | false)[]): El {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue
    if (k === "class") el.className = v
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v)
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v)
    else el.setAttribute(k, String(v))
  }
  for (const c of kids) if (c != null && c !== false) el.append(typeof c === "string" ? document.createTextNode(c) : c)
  return el
}
const $ = (sel: string) => document.querySelector(sel) as El
/** replaceChildren without the DOM turning null/false into the text "null". */
function put(el: El, ...kids: (Node | string | null | undefined | false)[]) {
  el.replaceChildren(...(kids.filter((k) => k != null && k !== false) as (Node | string)[]))
}

function fmtDur(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return "…"
  if (sec < 1) return `${Math.round(sec * 1000)}ms`
  if (sec < 60) return `${sec.toFixed(1)}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m${String(Math.floor(sec % 60)).padStart(2, "0")}s`
  return `${Math.floor(sec / 3600)}h${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}m`
}
function tok(n: number | undefined): string {
  if (!n) return "0"
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}
function ago(ts: number): string {
  const d = Date.now() / 1000 - ts
  if (d < 60) return "just now"
  if (d < 3600) return `${Math.floor(d / 60)}m ago`
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`
  if (d < 86400 * 30) return `${Math.floor(d / 86400)}d ago`
  return new Date(ts * 1000).toISOString().slice(0, 10)
}
function clock(ts: number | null): string {
  if (ts == null) return "—"
  const d = new Date(ts * 1000)
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" })
}
function tilde(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~")
}
async function req(name: string, input?: unknown, timeoutMs = 60000): Promise<any> {
  return orca.plugin.request(name, input, { timeoutMs })
}

const TYPE: Record<string, { label: string; short: string; cls: string }> = {
  session: { label: "TRACE", short: "TRACE", cls: "t-trace" },
  turn: { label: "SPAN", short: "SPAN", cls: "t-span" },
  llm: { label: "GENERATION", short: "GEN", cls: "t-gen" },
  tool: { label: "TOOL", short: "TOOL", cls: "t-tool" },
  server: { label: "TOOL", short: "TOOL", cls: "t-server" },
  agent: { label: "AGENT", short: "AGENT", cls: "t-agent" },
  hook: { label: "HOOK", short: "HOOK", cls: "t-hook" },
  event: { label: "EVENT", short: "EVENT", cls: "t-event" },
}
const badge = (kind: string, long = false) => h("span", { class: `badge ${TYPE[kind]?.cls ?? ""}` }, long ? TYPE[kind]?.label ?? kind : TYPE[kind]?.short ?? kind)

// ------------------------------------------------------------------ state
interface Row {
  id: string; kind: string; name: string; start: number | null; end: number | null; dur: number | null
  error: boolean; open: boolean; kids: number; model?: string; tool?: string; calls?: string[]; tokIn?: number; tokOut?: number; timing?: string
}
interface Flat { node: Row; depth: number; axis: [number, number] | null; parent: string | null; more?: { span: string; offset: number } }

const S = {
  view: "list" as "list" | "trace",
  sessions: [] as any[],
  agents: [] as any[],
  agentFilter: "",
  q: "",
  session: null as null | { agent: string; id: string },
  trace: null as any,
  kids: new Map<string, { rows: Row[]; total: number }>(),
  expanded: new Set<string>(),
  selected: null as string | null,
  mode: "tree" as "tree" | "timeline",
  tab: "preview" as "preview" | "json",
  full: false,
  detail: null as any,
  detailFor: "",
  narrowDetail: false,
  version: 0,
  live: false,
  loading: "",
  error: "",
  showHooks: false,
}

// ------------------------------------------------------------------ data
let saveTimer: any = null
function saveState() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => void req("ui.state.set", { session: S.view === "trace" ? S.session : null, selected: S.selected, mode: S.mode }).catch(() => {}), 400)
}

async function loadSessions(refresh = false) {
  S.loading = "Finding sessions…"
  render()
  try {
    const r = await req("sessions.list", { refresh })
    S.sessions = r.sessions
    S.agents = r.agents
    S.error = ""
  } catch (e: any) {
    S.error = `${e.code ?? "error"}: ${e.message}`
  }
  S.loading = ""
  render()
}

async function fetchKids(span: string, offset = 0) {
  if (!S.session) return
  const r = await req("trace.children", { ...S.session, span, offset })
  const prev = offset ? S.kids.get(span)?.rows ?? [] : []
  S.kids.set(span, { rows: [...prev, ...r.rows], total: r.total })
}

async function openSession(agent: string, id: string, restoreSelected?: string | null) {
  S.view = "trace"
  S.session = { agent, id }
  S.trace = null
  S.kids.clear()
  S.expanded.clear()
  S.detail = null
  S.detailFor = ""
  S.selected = null
  S.narrowDetail = false
  S.loading = "Reading the session…"
  render()
  try {
    S.trace = await req("trace.open", S.session, 120000)
    S.version = S.trace.version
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
    if (restoreSelected) await reveal(restoreSelected)
    S.error = ""
  } catch (e: any) {
    S.error = `${e.code ?? "error"}: ${e.message}`
  }
  S.loading = ""
  render()
  if (S.selected) void loadDetail(S.selected)
  saveState()
}

/** Expand the ancestors of a span (from a saved state) in one request, and select it. */
async function reveal(id: string) {
  if (!S.session) return
  const r = await req("trace.reveal", { ...S.session, span: id })
  if (!r.path?.length) return
  for (const k of r.kids) S.kids.set(k.span, { rows: k.rows, total: k.total })
  for (const p of r.path) S.expanded.add(p)
  S.selected = id
}

async function loadDetail(span: string) {
  if (!S.session) return
  const key = `${span}|${S.tab}|${S.full}|${S.version}`
  if (S.detailFor === key) return
  S.detailFor = key
  try {
    const d = await req("trace.detail", { ...S.session, span, tab: S.tab, full: S.full })
    if (S.detailFor !== key) return
    S.detail = d
  } catch (e: any) {
    S.detail = { error: `${e.code ?? "error"}: ${e.message}` }
  }
  renderDetail()
}

async function toggle(row: Row) {
  if (!row.kids) return
  if (S.expanded.has(row.id)) S.expanded.delete(row.id)
  else {
    S.expanded.add(row.id)
    if (!S.kids.has(row.id)) await fetchKids(row.id)
  }
  renderTree()
}

let polling = false
async function pollLive() {
  if (polling || S.view !== "trace" || !S.session || document.visibilityState !== "visible") return
  polling = true
  try {
    const p = await req("trace.poll", S.session)
    S.live = p.live
    if (p.changed) {
      S.version = p.version
      S.trace = await req("trace.open", S.session)
      for (const id of [...S.kids.keys()]) if (id === S.trace.root.id || S.expanded.has(id)) await fetchKids(id)
      renderHeader()
      renderTree()
      if (S.selected) void loadDetail(S.selected)
    } else renderHeader()
  } catch {}
  polling = false
}
setInterval(pollLive, 1500)

// ------------------------------------------------------------------ flatten tree
function flatten(): Flat[] {
  if (!S.trace) return []
  const out: Flat[] = []
  const root: Row = { ...S.trace.root, name: S.trace.meta?.title ?? S.trace.root.name }
  const maxTurn: number = S.trace.maxTurn
  const rootAxis: [number, number] | null = root.start != null && root.end != null ? [root.start, Math.max(root.end, root.start + 0.001)] : null
  out.push({ node: root, depth: 0, axis: rootAxis, parent: null })
  const rec = (span: string, depth: number, axis: [number, number] | null) => {
    const k = S.kids.get(span)
    if (!k) return
    for (const r of k.rows) {
      if (r.kind === "hook" && !S.showHooks && !r.error && (r.dur ?? 0) < 0.25) continue
      let ax = axis
      if (r.kind === "turn" && depth === 1) ax = r.start != null ? [r.start, r.start + Math.max(maxTurn, 0.001)] : null
      out.push({ node: r, depth, axis: ax, parent: span })
      const childAxis: [number, number] | null = r.kind === "turn" && r.start != null && r.end != null ? [r.start, Math.max(r.end, r.start + 0.001)] : ax
      if (S.expanded.has(r.id)) rec(r.id, depth + 1, childAxis)
    }
    if (k.rows.length < k.total) out.push({ node: { id: `${span}:more`, kind: "more", name: `Load ${Math.min(800, k.total - k.rows.length)} more of ${k.total - k.rows.length}`, start: null, end: null, dur: null, error: false, open: false, kids: 0 }, depth, axis: null, parent: span, more: { span, offset: k.rows.length } })
  }
  if (S.expanded.has(root.id)) rec(root.id, 1, rootAxis)
  return out
}

function split(row: Row): [string, string] {
  if (row.kind === "llm") return [String(row.model ?? row.name).split("/").pop()!.replace(/^claude-/, ""), row.calls?.length ? `→ ${row.calls.slice(0, 3).join(", ")}${row.calls.length > 3 ? "…" : ""}` : "→ reply"]
  const m = row.kind === "turn" ? row.name.match(/^(Turn \d+) · (.*)$/s) : null
  if (m) return [m[1]!, m[2]!]
  const i = row.name.indexOf(" · ")
  return i < 0 ? [row.name, ""] : [row.name.slice(0, i), row.name.slice(i + 3)]
}

// ------------------------------------------------------------------ render: shell
function render() {
  const app = $("#app")
  put(app)
  if (S.view === "list") app.append(renderList())
  else app.append(h("div", { class: "trace", id: "trace" }, h("div", { id: "header" }), h("div", { class: "body", id: "body" }, h("div", { class: "tree", id: "tree" }), h("div", { class: "detail", id: "detail" }))))
  if (S.view === "trace") {
    renderHeader()
    renderTree()
    renderDetail()
  }
}

function renderList(): El {
  const q = S.q.toLowerCase()
  const counts = new Map<string, number>()
  for (const s of S.sessions) counts.set(s.agent, (counts.get(s.agent) ?? 0) + 1)
  const search = h("input", { class: "search", type: "search", placeholder: "Search sessions", value: S.q }) as HTMLInputElement
  search.addEventListener("input", () => {
    S.q = search.value
    rerenderListBody()
  })
  const chips = h("div", { class: "chips" },
    h("button", { class: `chip ${S.agentFilter ? "" : "on"}`, onclick: () => { S.agentFilter = ""; render() } }, `All ${S.sessions.length}`),
    ...S.agents.filter((a) => counts.get(a.id)).map((a) =>
      h("button", { class: `chip ${S.agentFilter === a.id ? "on" : ""}`, onclick: () => { S.agentFilter = a.id; render() } },
        h("span", { class: "dot", style: { background: a.color } }), `${a.label} ${counts.get(a.id)}`)),
  )
  const wrap = h("div", { class: "list" },
    h("div", { class: "bar" },
      h("div", { class: "title" }, "Agent traces"),
      h("button", { class: "icon-btn", title: "Rescan", onclick: () => loadSessions(true) }, "↻")),
    search, chips,
    S.loading ? h("div", { class: "muted pad" }, S.loading) : null,
    S.error ? h("div", { class: "err pad" }, S.error) : null,
    h("div", { id: "list-body" }),
  )
  queueMicrotask(rerenderListBody)
  return wrap
}

function rerenderListBody() {
  const body = document.getElementById("list-body")
  if (!body) return
  const q = S.q.toLowerCase()
  const shown = S.sessions.filter((s) => (!S.agentFilter || s.agent === S.agentFilter) && (!q || `${s.title} ${s.cwd} ${s.id} ${s.agentLabel}`.toLowerCase().includes(q)))
  const now = Date.now() / 1000
  put(body, 
    ...shown.slice(0, 400).map((s) =>
      h("button", { class: "session", onclick: () => openSession(s.agent, s.id) },
        h("div", { class: "s-title" }, now - s.updated < 120 ? h("span", { class: "live-dot", title: "live" }) : null, s.title),
        h("div", { class: "s-meta" },
          h("span", { class: "dot", style: { background: s.color } }), s.agentLabel,
          s.cwd ? h("span", { class: "sep" }, "·") : null, s.cwd ? tilde(s.cwd) : null,
          h("span", { class: "sep" }, "·"), ago(s.updated)))),
    shown.length > 400 ? h("div", { class: "muted pad" }, `${shown.length - 400} more — refine the search`) : (shown.length ? null : h("div", { class: "muted pad" }, S.loading ? "" : "No sessions match")),
  )
}

function pill(label: string, value: string, cls = "") {
  return h("span", { class: `pill ${cls}` }, label ? h("span", { class: "pl" }, label) : null, h("b", {}, value))
}

function renderHeader() {
  const el = document.getElementById("header")
  if (!el) return
  const t = S.trace
  const m = t?.meta
  put(el, 
    h("div", { class: "bar" },
      h("button", { class: "icon-btn", title: "Back to sessions", onclick: () => { S.view = "list"; S.session = null; render(); saveState() } }, "←"),
      h("div", { class: "title", title: m?.title ?? "" }, m?.title ?? "…"),
      S.live ? h("span", { class: "live" }, "● LIVE") : null,
      h("div", { class: "seg" },
        h("button", { class: S.mode === "tree" ? "on" : "", onclick: () => { S.mode = "tree"; renderHeader(); renderTree(); saveState() } }, "Tree"),
        h("button", { class: S.mode === "timeline" ? "on" : "", onclick: () => { S.mode = "timeline"; renderHeader(); renderTree(); saveState() } }, "Timeline"),
        h("button", { class: S.showHooks ? "on" : "", title: "Show every hook (fast ones are hidden)", onclick: () => { S.showHooks = !S.showHooks; renderHeader(); renderTree() } }, "Hooks"))),
    t ? h("div", { class: "pills" },
      pill("", m.agent, "pa"),
      pill("Latency", fmtDur(t.root.dur)),
      pill("Turns", String(t.stats.turns)),
      pill("Gen", `${t.stats.llm} · Σ${fmtDur(t.stats.llmTime)}`, "pg"),
      pill("Tools", `${t.stats.tool} · Σ${fmtDur(t.stats.toolTime)}`, "pt"),
      t.stats.agent ? pill("Agents", String(t.stats.agent), "pagent") : null,
      pill("Tokens", `${tok(t.stats.tokIn)} → ${tok(t.stats.tokOut)}`),
      t.stats.errors ? pill("Errors", String(t.stats.errors), "perr") : null) : null,
    m?.cwd || m?.branch || m?.version ? h("div", { class: "env" }, [tilde(m.cwd ?? ""), m.branch, m.version, m.model].filter(Boolean).join("  ·  ")) : null,
    m?.notes?.length ? h("div", { class: "notes" }, "⚠ " + m.notes.join("  ·  ")) : null,
    S.loading ? h("div", { class: "muted pad" }, S.loading) : null,
    S.error ? h("div", { class: "err pad" }, S.error) : null,
  )
}

// ------------------------------------------------------------------ render: tree
function lane(f: Flat): El | null {
  const n = f.node
  if (!f.axis || n.start == null) return h("div", { class: "lane" })
  const [a0, a1] = f.axis
  const span = a1 - a0
  const end = n.end ?? n.start
  const left = Math.max(0, Math.min(100, ((n.start - a0) / span) * 100))
  const width = Math.max(0.6, Math.min(100 - left, ((end - n.start) / span) * 100))
  return h("div", { class: "lane" }, h("div", { class: `bar-fill ${TYPE[n.kind]?.cls ?? ""} ${n.error ? "is-err" : ""} ${n.open ? "is-open" : ""}`, style: { left: `${left}%`, width: `${width}%` } }))
}

function renderTree() {
  const el = document.getElementById("tree")
  if (!el || !S.trace) return
  const rows = flatten()
  const narrow = (document.getElementById("body")?.clientWidth ?? 0) < 720
  document.getElementById("body")!.classList.toggle("narrow", narrow)
  document.getElementById("body")!.classList.toggle("show-detail", narrow && S.narrowDetail)
  const scroll = el.scrollTop
  el.classList.toggle("timeline", S.mode === "timeline")
  put(el, 
    ...rows.map((f) => {
      const n = f.node
      if (f.more) return h("button", { class: "row more", style: { paddingLeft: `${8 + f.depth * 14}px` }, onclick: async () => { await fetchKids(f.more!.span, f.more!.offset); renderTree() } }, n.name)
      const [main, sub] = split(n)
      const caret = n.kids ? (S.expanded.has(n.id) ? "▾" : "▸") : ""
      const row = h("div", { class: `row ${S.selected === n.id ? "sel" : ""} ${n.error ? "err" : ""}`, "data-id": n.id, tabindex: "-1" },
        h("span", { class: "indent", style: { width: `${f.depth * 14}px` } }),
        h("span", { class: "caret", onclick: (e: Event) => { e.stopPropagation(); void toggle(n) } }, caret),
        badge(n.kind),
        h("span", { class: "name" }, n.open ? h("span", { class: "running" }, "◌ ") : null, h("b", {}, main), sub ? h("span", { class: "sub" }, " " + sub) : null),
        S.mode === "tree" && (n.tokIn || n.tokOut) && n.kind === "llm" ? h("span", { class: "tok" }, `${tok(n.tokIn)}→${tok(n.tokOut)}`) : null,
        h("span", { class: `dur ${(n.dur ?? 0) >= 30 ? "slow" : (n.dur ?? 0) >= 5 ? "mid" : ""}` }, fmtDur(n.dur)),
        S.mode === "timeline" ? lane(f) : null)
      row.addEventListener("click", () => select(n))
      row.addEventListener("dblclick", () => void toggle(n))
      return row
    }),
  )
  el.scrollTop = scroll
}

function select(n: Row) {
  S.selected = n.id
  saveState()
  S.full = false
  S.narrowDetail = true
  renderTree()
  renderDetail()
  void loadDetail(n.id)
}

// ------------------------------------------------------------------ render: detail
const HL_ALIAS: Record<string, string> = { typescriptreact: "typescript", zig: "plaintext" }
function hl(code: string, lang?: string): El {
  const el = h("code", { class: "hljs" })
  const l = lang ? HL_ALIAS[lang] ?? lang : undefined
  if (l && hljs.getLanguage(l) && code.length < 400_000) el.innerHTML = hljs.highlight(code, { language: l, ignoreIllegals: true }).value
  else el.textContent = code
  return el
}

function codeBlock(b: any): El {
  const lang = b.ft ?? b.lang
  const lines = String(b.text).split("\n")
  const pre = h("pre", { class: `code ${b.wrap ? "wrap" : ""} ${b.tone === "error" ? "is-err" : ""}` })
  if (b.numbers) {
    const offset = b.offset ?? 0
    const gutter = h("span", { class: "gutter" }, lines.map((_, i) => String(i + 1 + offset)).join("\n"))
    pre.append(gutter)
  } else if (b.label) pre.append(h("span", { class: "gutter prompt" }, lines.map((_, i) => (i ? "" : b.label)).join("\n")))
  pre.append(b.tone === "error" ? h("code", {}, b.text) : hl(b.text, lang))
  return pre
}

function diffBlock(b: any): El {
  const lang = HL_ALIAS[b.ft ?? b.lang ?? ""] ?? (b.ft ?? b.lang)
  const table = h("div", { class: "diff" })
  let o = 0, nn = 0
  for (const line of String(b.diff).split("\n")) {
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff ") || line.startsWith("index ")) continue
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/)
    if (m) {
      o = Number(m[1]); nn = Number(m[2])
      table.append(h("div", { class: "d-hunk" }, line))
      continue
    }
    if (line === "" ) continue
    const sign = line[0]
    const text = line.slice(1)
    const cls = sign === "+" ? "d-add" : sign === "-" ? "d-del" : "d-ctx"
    const ln = b.numbers ? (sign === "+" ? `${nn++}` : sign === "-" ? `${o++}` : (o++, `${nn++}`)) : ""
    const content = lang && hljs.getLanguage(lang) ? h("code", {}) : h("code", {}, text)
    if (lang && hljs.getLanguage(lang)) content.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
    table.append(h("div", { class: `d-line ${cls}` }, h("span", { class: "d-num" }, ln), h("span", { class: "d-sign" }, sign === " " ? "" : sign), content))
  }
  return table
}

/** Tiny markdown renderer: text is always escaped (via text nodes); supports fences, headings, lists, quotes, inline code/bold/italic. */
function md(src: string): El {
  const root = h("div", { class: "md" })
  const lines = src.replace(/\r/g, "").split("\n")
  let i = 0
  const inline = (s: string): Node[] => {
    const out: Node[] = []
    const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<![*\w])\*[^*\n]+\*(?!\w)|\[[^\]\n]+\]\([^)\s]+\))/g
    let last = 0
    for (const m of s.matchAll(re)) {
      if (m.index! > last) out.push(document.createTextNode(s.slice(last, m.index)))
      const t = m[0]
      if (t.startsWith("`")) out.push(h("code", { class: "ic" }, t.slice(1, -1)))
      else if (t.startsWith("**")) out.push(h("strong", {}, t.slice(2, -2)))
      else if (t.startsWith("*")) out.push(h("em", {}, t.slice(1, -1)))
      else {
        const mm = t.match(/^\[([^\]]+)\]\(([^)]+)\)$/)!
        out.push(h("span", { class: "link", title: mm[2] }, mm[1]))
      }
      last = m.index! + t.length
    }
    if (last < s.length) out.push(document.createTextNode(s.slice(last)))
    return out
  }
  while (i < lines.length) {
    const line = lines[i]!
    const fence = line.match(/^\s*```(\w[\w+-]*)?\s*$/)
    if (fence) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) body.push(lines[i++]!)
      i++
      root.append(h("pre", { class: "code" }, hl(body.join("\n"), fence[1])))
      continue
    }
    const head = line.match(/^(#{1,6})\s+(.*)$/)
    if (head) {
      root.append(h(`h${Math.min(6, head[1]!.length + 2)}`, {}, ...inline(head[2]!)))
      i++
      continue
    }
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const ul = h("ul", {})
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i]!)) {
        const indent = lines[i]!.match(/^\s*/)![0].length
        ul.append(h("li", { style: { marginLeft: `${indent * 6}px` } }, ...inline(lines[i]!.replace(/^\s*([-*+]|\d+\.)\s+/, ""))))
        i++
      }
      root.append(ul)
      continue
    }
    if (/^\s*>/.test(line)) {
      const q: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i]!)) q.push(lines[i++]!.replace(/^\s*>\s?/, ""))
      root.append(h("blockquote", {}, ...inline(q.join("\n"))))
      continue
    }
    if (!line.trim()) {
      i++
      continue
    }
    const para: string[] = []
    while (i < lines.length && lines[i]!.trim() && !/^\s*(```|#{1,6}\s|[-*+]\s|\d+\.\s|>)/.test(lines[i]!)) para.push(lines[i++]!)
    root.append(h("p", {}, ...inline(para.join("\n"))))
  }
  return root
}

const imageCache = new Map<string, string>()
async function loadImage(key: string, img: HTMLImageElement, cap: El) {
  if (!S.session) return
  try {
    let url = imageCache.get(key)
    if (!url) {
      let b64 = ""
      let offset = 0
      let mime = "image/png"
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
      imageCache.set(key, url)
    }
    img.src = url
    img.onload = () => (cap.textContent = `${cap.textContent?.split(" · ")[0]} · ${img.naturalWidth}×${img.naturalHeight} · click to enlarge`)
  } catch (e: any) {
    cap.textContent = `image unavailable (${e.code ?? e.message})`
  }
}

function lightbox(src: string) {
  const box = h("div", { class: "lightbox", onclick: () => box.remove() }, h("img", { src }))
  document.body.append(box)
}

function block(b: any, first: boolean): El | null {
  switch (b.k) {
    case "md":
      return h("div", { class: b.muted ? "muted" : "" }, md(b.text))
    case "text":
      return h("div", { class: `txt ${b.italic ? "it" : ""} ${b.fg === "muted" ? "muted" : ""}` }, b.text)
    case "role":
      return h("div", { class: `role r-${String(b.role).replace(/\W+/g, "-")} ${first ? "first" : ""} ${b.error ? "is-err" : ""}` }, h("b", {}, b.role), b.name ? h("span", { class: "muted" }, "  " + b.name) : null)
    case "code":
      return codeBlock(b)
    case "diff":
      return diffBlock(b)
    case "kv":
      return h("div", { class: "kv" }, ...b.rows.flatMap(([k, v, c]: [string, string, string?]) => [h("div", { class: "k" }, k), h("div", { class: `v ${c ? "c-" + c : ""}` }, v)]))
    case "image": {
      const cap = h("div", { class: "cap" }, `${b.mime} · ${Math.round(b.bytes / 1024)} KB`)
      const img = h("img", { class: "img", alt: "image from the transcript" }) as HTMLImageElement
      img.addEventListener("click", () => img.src && lightbox(img.src))
      void loadImage(b.key, img, cap)
      return h("div", { class: "image" }, img, cap)
    }
    case "todo":
      return h("div", { class: "todo" }, ...b.items.map((t: any) => {
        const done = /complete|done/i.test(t.status), doing = /progress|active/i.test(t.status)
        return h("div", { class: `todo-i ${done ? "done" : doing ? "doing" : ""}` }, h("span", { class: "box" }, done ? "☑" : doing ? "◐" : "☐"), t.text)
      }))
    case "calls":
      return h("div", { class: "calls" }, ...b.items.map((c: any) => h("div", { class: `call ${c.error ? "is-err" : ""}` }, h("span", { class: "arrow" }, "▸"), h("b", {}, c.name), c.summary ? h("span", { class: "muted" }, "  " + c.summary) : null)))
    case "more":
      return h("button", { class: "more-btn", onclick: () => { S.full = true; S.detailFor = ""; void loadDetail(S.selected!) } }, `${b.text.replace(/ — o to expand/, "")} — show everything`)
  }
  return null
}

function renderDetail() {
  const el = document.getElementById("detail")
  if (!el) return
  const d = S.detail
  if (!S.selected) return put(el, h("div", { class: "muted pad" }, "Select an observation"))
  if (!d || d.node?.id !== S.selected) return put(el, h("div", { class: "muted pad" }, "Loading…"))
  if (d.error) return put(el, h("div", { class: "err pad" }, d.error))
  const n: Row = d.node
  const pills: (El | null)[] = [pill("Latency", fmtDur(n.dur))]
  if (n.error) pills.push(pill("", "ERROR", "perr"))
  if (n.open) pills.push(pill("", "RUNNING", "pwarn"))
  if (n.kind === "llm") {
    if (n.tokIn || n.tokOut) pills.push(pill("Tokens", `${(n.tokIn ?? 0).toLocaleString()} → ${(n.tokOut ?? 0).toLocaleString()}`))
    if (n.model) pills.push(pill("", n.model, "pg"))
    if (n.timing !== "exact") pills.push(pill("", "inferred timing", "pwarn"))
  }
  if (n.tool) pills.push(pill("", n.tool, "pt"))
  if (d.offset != null) pills.push(pill("at", `+${fmtDur(d.offset)} in turn ${d.turnIndex}`))
  const scroll = el.scrollTop
  put(el, 
    h("div", { class: "d-head" },
      h("button", { class: "icon-btn back-detail", onclick: () => { S.narrowDetail = false; renderTree() } }, "←"),
      badge(n.kind, true), h("span", { class: "d-name" }, n.name)),
    h("div", { class: "d-sub muted" }, clock(n.start), "   ", h("span", { class: "faint" }, n.id.length < 64 ? n.id : "")),
    h("div", { class: "pills" }, ...pills),
    h("div", { class: "tabs" },
      h("button", { class: S.tab === "preview" ? "on" : "", onclick: () => { S.tab = "preview"; S.detailFor = ""; void loadDetail(S.selected!) } }, "Preview"),
      h("button", { class: S.tab === "json" ? "on" : "", onclick: () => { S.tab = "json"; S.detailFor = ""; void loadDetail(S.selected!) } }, "JSON")),
    ...d.cards.map((c: any) =>
      h("section", { class: `card ${c.tone === "error" ? "is-err" : ""}` },
        h("div", { class: "card-title" }, c.title),
        h("div", { class: "card-body" }, ...c.blocks.map((b: any, i: number) => block(b, i === 0))))),
  )
  if (d.node.id === S.selected) el.scrollTop = scroll
}

// ------------------------------------------------------------------ keyboard
document.addEventListener("keydown", (e) => {
  if (S.view !== "trace" || (e.target as El)?.tagName === "INPUT") return
  const rows = flatten().filter((f) => !f.more)
  const i = rows.findIndex((f) => f.node.id === S.selected)
  const cur = rows[i]?.node
  if (e.key === "ArrowDown" || e.key === "j") rows[i + 1] && select(rows[i + 1]!.node)
  else if (e.key === "ArrowUp" || e.key === "k") rows[i - 1] && select(rows[i - 1]!.node)
  else if ((e.key === "ArrowRight" || e.key === "l") && cur && cur.kids && !S.expanded.has(cur.id)) void toggle(cur)
  else if ((e.key === "ArrowLeft" || e.key === "h") && cur) {
    if (S.expanded.has(cur.id) && cur.kids) void toggle(cur)
    else {
      const p = rows[i]?.parent
      const pr = rows.find((f) => f.node.id === p)
      if (pr) select(pr.node)
    }
  } else if (e.key === "Enter" && cur) void toggle(cur)
  else if (e.key === "Escape") {
    if (S.narrowDetail) {
      S.narrowDetail = false
      renderTree()
    } else {
      S.view = "list"
      render()
    }
  } else if (e.key === "t") {
    S.mode = S.mode === "tree" ? "timeline" : "tree"
    renderTree()
  } else return
  e.preventDefault()
  document.querySelector(".row.sel")?.scrollIntoView({ block: "nearest" })
})

new ResizeObserver(() => S.view === "trace" && renderTree()).observe(document.documentElement)
orca.on("theme", () => {})
render()
void (async () => {
  await loadSessions()
  try {
    const st = await req("ui.state.get")
    if (st?.mode) S.mode = st.mode
    if (st?.session && S.sessions.some((s) => s.agent === st.session.agent && s.id === st.session.id)) await openSession(st.session.agent, st.session.id, st.selected)
  } catch {}
})()
