/**
 * The data service behind the Orca panel (and testable outside Orca): sessions, paged span trees,
 * observation detail (cards with images replaced by references), chunked images, live polling.
 * Every handler takes ids only and rebuilds its cache from cold, because Orca stops idle workers.
 */
import { ADAPTERS, adapterFor } from "../adapters"
import { fmtDur, type ImageRef } from "../core/format"
import type { AgentId, SessionHandle, SessionRef } from "../core/session"
import { aggregate, Span, spanDuration } from "../core/span"
import { imagesFor, observationCards, observationJson, type Block, type Card } from "../ui/blocks"

export const MAX_ANSWER = 900_000 // stay under Orca's 1 MiB answer cap
const IMAGE_CHUNK = 700_000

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

export interface NodeRow {
  id: string
  kind: Span["kind"]
  name: string
  start: number | null
  end: number | null
  dur: number | null
  error: boolean
  open: boolean
  kids: number
  model?: string
  tool?: string
  calls?: string[]
  tokIn?: number
  tokOut?: number
  timing?: string
}

export type WireBlock = Exclude<Block, { k: "image" }> | { k: "image"; key: string; mime: string; bytes: number }
export interface WireCard {
  title: string
  tone?: "error"
  blocks: WireBlock[]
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

function get(agent: AgentId, id: string): Open {
  const key = `${agent}:${id}`
  let o = open.get(key)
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

function row(sp: Span): NodeRow {
  const u = sp.attrs.usage
  const r: NodeRow = {
    id: sp.id, kind: sp.kind, name: sp.name.length > 300 ? sp.name.slice(0, 299) + "…" : sp.name,
    start: sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? sp.subtreeStart() : sp.start,
    end: sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? sp.subtreeEnd() : sp.end,
    dur: spanDuration(sp), error: sp.error, open: sp.open, kids: sp.children.length,
  }
  if (sp.kind === "llm") {
    r.model = String(sp.attrs.model ?? "")
    r.calls = (sp.attrs.calls ?? []).slice(0, 8)
    r.timing = sp.attrs.timing
    if (u) {
      r.tokIn = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)
      r.tokOut = u.output ?? 0
    }
  } else if (sp.kind === "tool" || sp.kind === "server") r.tool = sp.attrs.tool
  else if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const g = aggregate(sp)
    r.tokIn = g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite
    r.tokOut = g.tokens.output
  }
  return r
}

// ------------------------------------------------------------------ handlers

export function listSessions(input: { refresh?: boolean } = {}) {
  const rows: SessionRow[] = sessions(!!input.refresh).slice(0, 3000).map((r) => {
    const a = ADAPTERS.find((x) => x.id === r.agent)!
    return { agent: r.agent, agentLabel: a.label, color: a.color, id: r.id, title: r.title.slice(0, 300), cwd: r.cwd, updated: r.updated, size: r.size }
  })
  return { sessions: rows, agents: ADAPTERS.map((a) => ({ id: a.id, label: a.label, color: a.color })) }
}

export function openTrace(input: { agent: AgentId; id: string }) {
  const o = get(input.agent, input.id)
  const m = o.h.meta()
  const g = aggregate(o.h.root)
  const turns = o.h.root.children.filter((c) => c.kind === "turn")
  let maxTurn = 0.001
  for (const t of turns) {
    const s = t.subtreeStart(), e = t.subtreeEnd()
    if (s != null && e != null) maxTurn = Math.max(maxTurn, e - s)
  }
  return {
    version: o.version,
    meta: { ...m, agent: o.ref.agent, id: o.ref.id },
    root: row(o.h.root),
    stats: {
      turns: turns.length, llm: g.llm, tool: g.tool, agent: g.agent, errors: g.errors,
      llmTime: g.llmTime, toolTime: g.toolTime,
      tokIn: g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite, tokOut: g.tokens.output,
      models: [...g.models].map(([k, n]) => ({ model: k, n })),
      byTool: [...g.byTool].sort((a, b) => b[1].total - a[1].total).slice(0, 25)
        .map(([name, t]) => ({ name, n: t.n, err: t.err, total: t.total, max: t.max, p50: [...t.durs].sort((a, b) => a - b)[Math.floor(t.durs.length / 2)] ?? 0 })),
    },
    maxTurn,
    lastWrite: o.h.lastWrite(),
  }
}

/** Children of one span, paged so an answer stays far below the cap. */
export function children(input: { agent: AgentId; id: string; span: string; offset?: number; limit?: number }) {
  const o = get(input.agent, input.id)
  const sp = input.span === o.h.root.id ? o.h.root : o.byId.get(input.span)
  if (!sp) throw Object.assign(new Error("unknown span"), { code: "not_found" })
  const offset = input.offset ?? 0
  const limit = Math.min(input.limit ?? 800, 2000)
  const rows = sp.children.slice(offset, offset + limit).map(row)
  return { span: sp.id, total: sp.children.length, offset, rows, version: o.version }
}

function wire(cards: Card[], o: Open, sp: Span): WireCard[] {
  let n = 0
  return cards.map((c) => ({
    title: c.title, tone: c.tone,
    blocks: c.blocks.map((b): WireBlock => {
      if (b.k !== "image") return b
      const key = `${sp.id}#${n++}`
      o.images.set(key, b.img)
      return { k: "image", key, mime: b.img.mime, bytes: Math.floor((b.img.b64.length * 3) / 4) }
    }),
  }))
}

/** Shrink the largest text blocks until the answer fits under the cap. */
function fit(cards: WireCard[]): WireCard[] {
  let size = JSON.stringify(cards).length
  while (size > MAX_ANSWER) {
    let big: { b: any; key: "text" | "diff" } | null = null
    let bigLen = 0
    for (const c of cards) for (const b of c.blocks as any[]) {
      const key = b.k === "diff" ? "diff" : "text"
      const v = b[key]
      if (typeof v === "string" && v.length > bigLen) (big = { b, key }), (bigLen = v.length)
    }
    if (!big || bigLen < 2000) break
    const keep = Math.max(1000, bigLen - (size - MAX_ANSWER) - 2000)
    big.b[big.key] = big.b[big.key].slice(0, keep) + `\n… [${(bigLen - keep).toLocaleString()} more characters not sent to the panel]`
    if (big.key === "diff") Object.assign(big.b, { k: "code", text: big.b.diff, lang: "diff" })
    size = JSON.stringify(cards).length
  }
  return cards
}

export function detail(input: { agent: AgentId; id: string; span: string; full?: boolean; tab?: "preview" | "json" }) {
  const o = get(input.agent, input.id)
  const sp = input.span === o.h.root.id ? o.h.root : o.byId.get(input.span)
  if (!sp) throw Object.assign(new Error("unknown span"), { code: "not_found" })
  const cards: WireCard[] =
    input.tab === "json"
      ? [{ title: "Observation", blocks: [{ k: "code", text: observationJson(sp, null, !!input.full), lang: "json" }] }]
      : wire(observationCards(sp, null, !!input.full), o, sp)
  const turn = sp.turn()
  return {
    node: row(sp),
    turnIndex: turn?.attrs.index ?? null,
    offset: turn && sp !== turn && sp.start != null && turn.start != null ? sp.start - turn.start : null,
    cards: fit(cards),
    version: o.version,
  }
}

/** Everything needed to show one span: its ancestor chain and each ancestor's children, in one answer. */
export function reveal(input: { agent: AgentId; id: string; span: string }) {
  const o = get(input.agent, input.id)
  const sp = o.byId.get(input.span)
  if (!sp) return { path: [], kids: [] }
  const chain: Span[] = []
  for (let a = sp.parent; a; a = a.parent) chain.unshift(a)
  const kids = chain.map((a) => ({ span: a.id, total: a.children.length, rows: a.children.slice(0, 800).map(row) }))
  return { path: chain.map((a) => a.id), kids, version: o.version }
}

export function image(input: { agent: AgentId; id: string; key: string; offset?: number }) {
  const o = get(input.agent, input.id)
  let img = o.images.get(input.key)
  if (!img) {
    // cold worker: rebuild the detail that issued this key
    const spanId = input.key.slice(0, input.key.lastIndexOf("#"))
    const sp = o.byId.get(spanId) ?? (spanId === o.h.root.id ? o.h.root : undefined)
    if (sp) wire(observationCards(sp, null, false), o, sp)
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
  return { version: o.version, changed, lastWrite: lw, live: Date.now() / 1000 - lw < 120 }
}

export { fmtDur, imagesFor }
