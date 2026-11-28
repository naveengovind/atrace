/**
 * The data service behind the Orca panel (and testable outside Orca). It only moves specs: sessions,
 * run headers, paged tree rows, step details and chunked images. What to show is decided in src/view.
 * Every handler takes ids only and rebuilds its cache from cold, because Orca stops idle workers.
 */
import { ADAPTERS, adapterFor } from "../adapters"
import type { ImageRef } from "../core/format"
import type { AgentId, SessionHandle, SessionRef } from "../core/session"
import type { Span } from "../core/span"
import { buildDetail } from "../view/detail"
import { buildRow, buildRun } from "../view/rows"
import { SPEC_VERSION, type Block, type DetailSpec, type RowSpec, type RunSpec } from "../view/spec"
import { kidsOf, pathTo, shownAs, type TreeOpts } from "../view/tree"
import { remoteHandle, type RemoteConversation } from "./remote"

export const MAX_ANSWER = 900_000 // stay under Orca's 1 MiB answer cap
const IMAGE_CHUNK = 700_000
const PAGE = 800

export interface SessionRow {
  agent: AgentId
  agentLabel: string
  color: string
  id: string
  title: string
  cwd: string
  updated: number
  size: number
}

interface Open {
  ref: SessionRef
  h: SessionHandle
  version: number
  byId: Map<string, Span>
  images: Map<string, ImageRef>
  lastWrite: number
}

let refs: SessionRef[] | null = null
let refsAt = 0
const open = new Map<string, Open>()
const MAX_OPEN = 3

function sessions(force = false): SessionRef[] {
  if (!refs || force || Date.now() - refsAt > 15_000) {
    const all: SessionRef[] = []
    for (const a of ADAPTERS) {
      try {
        all.push(...a.discover())
      } catch {}
    }
    all.sort((x, y) => y.updated - x.updated)
    refs = all
    refsAt = Date.now()
  }
  return refs
}

function index(o: Open) {
  o.byId = new Map()
  for (const sp of o.h.root.walk()) o.byId.set(sp.id, sp)
}

/** A remote agent's conversation, fetched by the worker through Orca; returns true when it changed. */
export function setRemote(id: string, c: RemoteConversation): boolean {
  const key = `remote:${id}`
  const o = open.get(key)
  if (o) {
    const changed = (o.h as any).update(c)
    if (changed) (o.version++, index(o))
    return changed
  }
  const h = remoteHandle(id, c)
  const n: Open = { ref: h.ref, h, version: 1, byId: new Map(), images: new Map(), lastWrite: h.lastWrite() }
  index(n)
  open.set(key, n)
  while (open.size > MAX_OPEN) open.delete(open.keys().next().value!)
  return true
}
export const hasRemote = (id: string) => open.has(`remote:${id}`)

function get(agent: AgentId, id: string): Open {
  const key = `${agent}:${id}`
  let o = open.get(key)
  if (!o && (agent as string) === "remote") throw Object.assign(new Error("remote conversation not loaded"), { code: "remote_not_loaded" })
  if (!o) {
    let ref = sessions().find((r) => r.agent === agent && r.id === id)
    if (!ref) ref = sessions(true).find((r) => r.agent === agent && r.id === id)
    if (!ref) throw Object.assign(new Error(`unknown session ${agent}:${id}`), { code: "not_found" })
    const h = adapterFor(agent).open(ref)
    h.poll()
    o = { ref, h, version: 1, byId: new Map(), images: new Map(), lastWrite: h.lastWrite() }
    index(o)
    open.set(key, o)
    while (open.size > MAX_OPEN) open.delete(open.keys().next().value!)
  } else {
    open.delete(key) // LRU bump
    open.set(key, o)
  }
  return o
}

function spanOf(o: Open, id: string): Span {
  const sp = id === o.h.root.id ? o.h.root : o.byId.get(id)
  if (!sp) throw Object.assign(new Error("unknown span"), { code: "not_found" })
  return sp
}

const tree = (hooks?: boolean): TreeOpts => ({ hooks: !!hooks })
const rows = (list: Span[], o: TreeOpts): RowSpec[] => list.map((c) => buildRow(c, o))

// ------------------------------------------------------------------ handlers

export function listSessions(input: { refresh?: boolean } = {}) {
  const list: SessionRow[] = sessions(!!input.refresh).slice(0, 3000).map((r) => {
    const a = ADAPTERS.find((x) => x.id === r.agent)!
    return { agent: r.agent, agentLabel: a.label, color: a.color, id: r.id, title: r.title.slice(0, 300), cwd: r.cwd, updated: r.updated, size: r.size }
  })
  return { v: SPEC_VERSION, sessions: list, agents: ADAPTERS.map((a) => ({ id: a.id, label: a.label, color: a.color })) }
}

export function openTrace(input: { agent: AgentId; id: string; hooks?: boolean }): { v: number; version: number; session: { agent: AgentId; id: string }; run: RunSpec; maxTurn: number; lastWrite: number } {
  const o = get(input.agent, input.id)
  const remote = (o.h as any).describe?.() as { agent: string; host: string } | undefined
  const kind = remote ? ADAPTERS.find((x) => x.id === ORCA_AGENT[remote.agent]) : undefined
  const a = ADAPTERS.find((x) => x.id === o.ref.agent) ?? { id: "remote", label: `${kind?.label ?? remote?.agent ?? "Agent"} on ${remote?.host ?? "another machine"}`, color: kind?.color ?? "#8c8c96" }
  const run = buildRun(o.h.root, o.h.meta(), { id: a.id, label: a.label, color: a.color }, tree(input.hooks))
  let maxTurn = 0.001
  for (const t of run.turns) if (t.dur != null) maxTurn = Math.max(maxTurn, t.dur)
  return { v: SPEC_VERSION, version: o.version, session: { agent: o.ref.agent, id: o.ref.id }, run, maxTurn, lastWrite: o.h.lastWrite() }
}

/** Rows under one span, paged so an answer stays far below the cap. */
export function children(input: { agent: AgentId; id: string; span: string; offset?: number; limit?: number; hooks?: boolean }) {
  const o = get(input.agent, input.id)
  const sp = spanOf(o, input.span)
  const offset = input.offset ?? 0
  const limit = Math.min(input.limit ?? PAGE, 2000)
  const list = kidsOf(sp, tree(input.hooks))
  return { v: SPEC_VERSION, span: sp.id, total: list.length, offset, rows: rows(list.slice(offset, offset + limit), tree(input.hooks)), version: o.version }
}

/** Shrink the largest text in the spec (folds included) until the answer fits under the cap. */
function fit(spec: DetailSpec): DetailSpec {
  let size = JSON.stringify(spec).length
  while (size > MAX_ANSWER) {
    let big: { b: any; key: "text" | "patch" } | null = null
    let bigLen = 0
    const scan = (blocks: Block[]) => {
      for (const b of blocks as any[]) {
        if (b.k === "fold") scan(b.blocks)
        const key = b.k === "diff" ? "patch" : "text"
        const v = b[key]
        if (typeof v === "string" && v.length > bigLen) (big = { b, key }), (bigLen = v.length)
      }
    }
    for (const s of spec.sections) scan(s.blocks)
    if (!big || bigLen < 2000) break
    const { b, key } = big as { b: any; key: "text" | "patch" }
    const keep = Math.max(1000, bigLen - (size - MAX_ANSWER) - 2000)
    const cut = b[key].slice(0, keep) + `\n… [${(bigLen - keep).toLocaleString("en-US")} more characters not sent to the panel]`
    if (key === "patch") {
      for (const k of Object.keys(b)) delete b[k]
      Object.assign(b, { k: "code", text: cut, lang: "diff" })
    } else b[key] = cut
    spec.truncated = true
    size = JSON.stringify(spec).length
  }
  return spec
}

export function detail(input: { agent: AgentId; id: string; span: string; full?: boolean; raw?: boolean; tab?: "preview" | "json" }) {
  const o = get(input.agent, input.id)
  const sp = spanOf(o, input.span)
  const { spec, assets } = buildDetail(sp, { full: !!input.full, raw: !!input.raw || input.tab === "json" })
  for (const [k, img] of assets) o.images.set(k, img)
  return { v: SPEC_VERSION, version: o.version, spec: fit(spec) }
}

/** Everything needed to show one span: its row's ancestor chain and each ancestor's rows, in one answer. */
export function reveal(input: { agent: AgentId; id: string; span: string; hooks?: boolean }) {
  const o = get(input.agent, input.id)
  const t = tree(input.hooks)
  const found = o.byId.get(input.span)
  if (!found) return { v: SPEC_VERSION, path: [], kids: [], select: null, version: o.version }
  const sp = shownAs(found, t)
  const chain = pathTo(sp, t)
  const kids = chain.map((a) => {
    const list = kidsOf(a, t)
    return { span: a.id, total: list.length, rows: rows(list.slice(0, PAGE), t) }
  })
  return { v: SPEC_VERSION, path: chain.map((a) => a.id), kids, select: sp.id, version: o.version }
}

export function image(input: { agent: AgentId; id: string; key: string; offset?: number }) {
  const o = get(input.agent, input.id)
  let img = o.images.get(input.key)
  if (!img) {
    // cold worker: rebuild the detail that issued this key (asset keys don't depend on size limits)
    const spanId = input.key.slice(0, input.key.lastIndexOf("#"))
    const sp = o.byId.get(spanId) ?? (spanId === o.h.root.id ? o.h.root : undefined)
    if (sp) for (const [k, v] of buildDetail(sp).assets) o.images.set(k, v)
    img = o.images.get(input.key)
  }
  if (!img) throw Object.assign(new Error("unknown image"), { code: "not_found" })
  const offset = input.offset ?? 0
  return { mime: img.mime, total: img.b64.length, offset, chunk: img.b64.slice(offset, offset + IMAGE_CHUNK) }
}

/** Pick up new data for a live session. Returns the new version when anything changed. */
export function poll(input: { agent: AgentId; id: string }) {
  const o = get(input.agent, input.id)
  const lw = o.h.lastWrite()
  let changed = false
  if (lw !== o.lastWrite) {
    o.lastWrite = lw
    if (o.h.poll()) {
      o.version++
      index(o)
      changed = true
    }
  }
  return { v: SPEC_VERSION, version: o.version, changed, lastWrite: lw, live: Date.now() / 1000 - lw < 120 }
}

/** Orca's agent ids → atrace adapters. */
const ORCA_AGENT: Record<string, AgentId> = {
  claude: "claude", codex: "codex", opencode: "opencode", opencode2: "opencode", cursor: "cursor",
  antigravity: "antigravity", gemini: "gemini", pi: "pi", droid: "droid", goose: "goose",
}

const samePath = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "")

/**
 * The transcript for an agent Orca reports: by its session id when known, else that agent's newest
 * session in the workspace folder (an agent that hasn't reported its session to Orca yet).
 */
export function locate(input: { agent?: string | null; sessionId?: string | null; cwd?: string | null; lastText?: string | null }): { agent: AgentId; id: string; how: "session" | "folder" } | null {
  const kind = input.agent ? ORCA_AGENT[input.agent] : undefined
  if (input.agent && !kind) return null // an agent atrace has no reader for
  // by the reported session id: the cached listing first (cheap), then one rescan for a brand-new session
  if (input.sessionId)
    for (const force of [false, true]) {
      const r = sessions(force).find((s) => s.id === input.sessionId && (!kind || s.agent === kind))
      if (r) return { agent: r.agent, id: r.id, how: "session" }
    }
  // else (or a forked id atrace doesn't list): that agent's sessions in the workspace folder
  if (input.cwd) {
    const inFolder = sessions(!input.sessionId).filter((s) => (!kind || s.agent === kind) && s.cwd && samePath(s.cwd, input.cwd!))
    if (inFolder.length) {
      const r = (input.lastText && byLastText(inFolder.slice(0, 6), input.lastText)) || inFolder[0]!
      return { agent: r.agent, id: r.id, how: "folder" }
    }
  }
  return null
}

/** Several sessions of one agent in one folder: the one whose last reply matches what Orca last saw. */
function byLastText(cands: SessionRef[], lastText: string): SessionRef | undefined {
  const norm = (t: string) => t.replace(/\s+/g, " ").trim().slice(0, 120)
  const want = norm(lastText)
  if (want.length < 12) return undefined
  for (const r of cands) {
    try {
      const h = adapterFor(r.agent).open(r)
      h.poll()
      let last = ""
      for (const sp of h.root.walk()) if (sp.kind === "llm") {
        const t = (sp.attrs.text ?? []).filter(Boolean).join("\n\n")
        if (t) last = t
      }
      if (last && (norm(last) === want || norm(last).startsWith(want.slice(0, 60)))) return r
    } catch {}
  }
  return undefined
}
