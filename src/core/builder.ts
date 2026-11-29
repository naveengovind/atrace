/**
 * TraceBuilder: the normalization layer. Every adapter translates its agent's on-disk format
 * into these calls; the builder owns turn detection, span nesting and timing rules, so all
 * agents end up as the same tree:  session → turn → llm / tool (→ hooks, subagent runs) / events.
 */
import { clip, oneLine, promptLabel, toolLabel, type ImageRef } from "./format"
import { Span, type Usage } from "./span"

export type Timing = "exact" | "inferred"

export interface PromptOpts {
  images?: ImageRef[]
  id?: string
  origin?: string | null
  meta?: boolean // injected/system content rather than something a person typed
  forceNewTurn?: boolean // the format marks turn boundaries explicitly
}

export interface LlmUpdate {
  start?: number | null // explicit request start, if the format records it
  model?: string
  text?: string
  thinking?: string
  usage?: Partial<Usage>
  stopReason?: string
  error?: string | boolean
  attrs?: Record<string, any>
}

export interface ToolCallOpts {
  llmId?: string
  /** run by another tool call (a code-mode script): nests under that call's span */
  parentToolId?: string
  server?: boolean // executed inside the model call (web search, advisor…), nests under the LLM span
  attrs?: Record<string, any>
  label?: string
  start?: number | null
}

export interface ToolResultOpts {
  images?: ImageRef[]
  output?: string
  error?: boolean | string
  meta?: Record<string, any>
  start?: number | null // some formats only record the result plus a duration
  durationMs?: number
}

/** How long after a turn ends trailing records (stop hooks, /commands) still belong to it. */
const TURN_GRACE_S = 300

export class TraceBuilder {
  root: Span
  cur: Span | null = null
  curClosed = false
  llms = new Map<string, Span>()
  tools = new Map<string, Span>()
  lastTs: number | null = null
  firstTs: number | null = null
  turnCount = 0
  private seq = 0

  /** flat mode = a subagent transcript: no turns, everything hangs off the root */
  constructor(id: string, name: string, readonly flat = false) {
    this.root = new Span(id, flat ? "agent" : "session", name, null)
    if (flat) this.cur = this.root
  }

  nextId(prefix: string) {
    // scoped to this builder: Claude builds each subagent with its own builder, and their counters overlap
    return `${this.root.id}:${prefix}:${++this.seq}`
  }

  /** Source ids are not always unique (Cursor reuses a turn id); spans the builder never looks up again get a suffix. */
  private used = new Set<string>()
  private uniq(id: string): string {
    let out = id
    for (let k = 2; this.used.has(out); k++) out = `${id}#${k}`
    this.used.add(out)
    return out
  }

  touch(ts: number | null | undefined) {
    if (ts == null) return
    if (this.firstTs == null) {
      this.firstTs = ts
      if (this.root.start == null) this.root.start = ts
    }
    this.lastTs = this.lastTs == null ? ts : Math.max(this.lastTs, ts)
    if (this.root.end == null || ts > this.root.end) this.root.end = ts
  }

  // ---------------------------------------------------------------- containers
  container(ts: number | null): Span {
    if (this.flat) return this.root
    if (!this.cur) this.newTurn(ts, "(continued)", { meta: true })
    else if (this.curClosed || this.idle()) {
      // activity long after a finished turn with no new prompt (e.g. a resumed session continuing on its own)
      const end = this.cur.subtreeEnd()
      if (ts != null && end != null && ts - end > TURN_GRACE_S) this.newTurn(ts, "(resumed without a new prompt)", { meta: true, origin: "resume" })
    }
    return this.cur!
  }

  /** Current turn if running or just finished, else the session (e.g. resume hooks days later). */
  openContainer(ts: number | null): Span {
    if (this.flat) return this.root
    if (!this.cur) return this.root
    const end = this.cur.subtreeEnd()
    const stale = ts != null && end != null && ts - end > TURN_GRACE_S
    // a running turn keeps its records; a finished (or idle, never-closed) turn only within the grace window
    if (!this.curClosed && !(stale && this.idle())) return this.cur
    return stale ? this.root : this.cur
  }

  private newTurn(ts: number | null, text: string, o: PromptOpts): Span {
    const n = ++this.turnCount
    const t = new Span(this.uniq(o.id ?? `turn:${n}`), "turn", "", ts, ts)
    t.attrs = { index: n, prompt: clip(text), origin: o.origin ?? null, meta: !!o.meta }
    if (o.images?.length) t.attrs.images = o.images
    labelTurn(t)
    this.root.add(t)
    this.cur = t
    this.curClosed = false
    return t
  }

  /** Nothing in the current turn is running and it has been quiet past the grace window (e.g. quit, then resumed). */
  private stale(ts: number | null): boolean {
    if (!this.cur || ts == null) return false
    const end = this.cur.subtreeEnd()
    if (end == null || ts - end <= TURN_GRACE_S) return false
    for (const x of this.cur.walk()) if (x.open) return false
    return true
  }

  /** Has the current turn's agent loop finished (last LLM call requested no tools, none running)? */
  private idle(): boolean {
    const t = this.cur
    if (!t) return true
    for (let i = t.children.length - 1; i >= 0; i--) {
      const c = t.children[i]!
      if (c.kind === "tool" && c.open) return false
      if (c.kind === "llm") return !(c.attrs.calls?.length)
    }
    return false
  }

  // ---------------------------------------------------------------- events
  prompt(ts: number | null, text: string, o: PromptOpts = {}) {
    this.touch(ts)
    if (this.flat) {
      if (this.root.attrs.prompt == null) this.root.attrs.prompt = clip(text)
      else this.note(ts, "message", text)
      return
    }
    const interrupt = text.startsWith("[Request interrupted")
    if (!interrupt && (o.forceNewTurn || !this.cur || this.curClosed || this.idle() || this.stale(ts))) {
      this.newTurn(ts, text, o)
      return
    }
    if (!this.cur) {
      this.newTurn(ts, text, { ...o, meta: true })
      return
    }
    if (this.cur.attrs.meta && !o.meta && !this.cur.children.some((c) => c.kind === "llm")) {
      // a meta preamble opened the turn; the real prompt labels it
      Object.assign(this.cur.attrs, { prompt: clip(text), origin: o.origin ?? null, meta: false })
      if (o.images?.length) this.cur.attrs.images = o.images
      labelTurn(this.cur)
      // injected context can be written long before the person types; the turn starts at the prompt
      if (ts != null && this.cur.start != null && ts > this.cur.start && !this.cur.children.length) {
        this.cur.start = ts
        this.cur.end = Math.max(this.cur.end ?? ts, ts)
      }
      return
    }
    const label = interrupt ? "interrupt" : o.meta ? "injected" : (o.origin ?? "message")
    this.note(ts, label, text, { id: o.id, images: o.images })
    if (interrupt) this.interrupt(ts)
  }

  interrupt(ts: number | null) {
    if (!this.cur) return
    this.curClosed = true
    this.cur.attrs.interrupted = true
    for (const c of this.cur.walk()) {
      if (c.open && (c.kind === "tool" || c.kind === "llm")) {
        c.open = false
        c.error = true
        c.end = ts ?? c.start
      }
    }
  }

  turnEnd(ts: number | null, durationMs?: number | null) {
    this.touch(ts)
    if (this.flat || !this.cur) return
    if (ts != null) this.cur.end = Math.max(this.cur.end ?? ts, ts)
    if (durationMs != null) this.cur.attrs.reportedDurationMs = durationMs
    this.curClosed = true
  }

  llm(id: string, ts: number | null, u: LlmUpdate = {}): Span {
    let sp = this.llms.get(id)
    if (!sp) {
      let start = u.start ?? this.lastTs ?? ts
      if (ts != null && start != null && start > ts) start = ts
      sp = new Span(id, "llm", u.model ?? "model", start, ts ?? start)
      sp.attrs = { model: u.model ?? "model", calls: [], timing: (u.start != null ? "exact" : "inferred") as Timing }
      this.container(ts).add(sp)
      this.llms.set(id, sp)
    }
    this.touch(ts)
    if (ts != null && (sp.end == null || ts > sp.end)) sp.end = ts
    if (u.start != null && (sp.start == null || u.start < sp.start || sp.attrs.timing !== "exact")) {
      sp.start = u.start
      sp.attrs.timing = "exact"
    }
    if (u.model) sp.name = sp.attrs.model = u.model
    if (u.text) (sp.attrs.text ??= []).push(u.text)
    if (u.thinking) (sp.attrs.thinking ??= []).push(u.thinking)
    if (u.usage) sp.attrs.usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, ...u.usage }
    if (u.stopReason) sp.attrs.stopReason = u.stopReason
    if (u.error) {
      sp.error = true
      sp.attrs.error = typeof u.error === "string" ? u.error : "error"
    }
    if (u.attrs) Object.assign(sp.attrs, u.attrs)
    return sp
  }

  toolCall(id: string, ts: number | null, name: string, input: any, o: ToolCallOpts = {}): Span {
    const existing = this.tools.get(id)
    if (existing) return existing
    const start = o.start ?? ts
    this.touch(ts)
    const sp = new Span(id, o.server ? "server" : "tool", o.label ?? toolLabel(name, input), start)
    sp.open = true
    sp.attrs = { tool: name, input, llm: o.llmId, ...o.attrs }
    const llm = o.llmId ? this.llms.get(o.llmId) : undefined
    if (llm && !o.server) llm.attrs.calls.push(name) // server tools run inside the model call
    const parentTool = o.parentToolId ? this.tools.get(o.parentToolId) : undefined
    if (parentTool) parentTool.add(sp)
    else if (o.server && llm) llm.add(sp)
    else this.container(ts).add(sp)
    this.tools.set(id, sp)
    return sp
  }

  toolResult(id: string, ts: number | null, o: ToolResultOpts = {}): Span | undefined {
    const sp = this.tools.get(id)
    this.touch(ts)
    if (!sp) return undefined
    if (o.start != null) sp.start = o.start
    let end = ts
    // a recorded duration beats the result timestamp (parallel batches share one result time)
    if (o.durationMs != null && sp.start != null) end = sp.start + o.durationMs / 1000
    sp.end = end ?? sp.end ?? sp.start
    sp.open = false
    if (o.output != null) sp.attrs.output = clip(o.output)
    if (o.images?.length) sp.attrs.images = o.images
    if (o.error) {
      sp.error = true
      if (typeof o.error === "string") sp.attrs.error = o.error.slice(0, 2000)
    }
    if (o.meta) sp.attrs.resultMeta = { ...(sp.attrs.resultMeta ?? {}), ...o.meta }
    return sp
  }

  hook(ts: number | null, name: string, durationMs: number, o: { toolId?: string; error?: boolean; attrs?: any; id?: string } = {}) {
    if (ts == null) return
    this.touch(ts)
    const sp = new Span(this.uniq(o.id ?? this.nextId("hook")), "hook", `hook · ${name}`, ts - durationMs / 1000, ts)
    sp.attrs = o.attrs ?? {}
    sp.error = !!o.error
    const parent = (o.toolId && this.tools.get(o.toolId)) || this.openContainer(ts)
    parent.add(sp)
  }

  note(ts: number | null, label: string, text: string, o: { error?: boolean; id?: string; root?: boolean; images?: ImageRef[] } = {}) {
    this.touch(ts)
    const sp = new Span(this.uniq(o.id ?? this.nextId("ev")), "event", `${label} · ${promptLabel(text, 70)}`, ts, ts)
    sp.attrs = { text: clip(text) }
    if (o.images?.length) sp.attrs.images = o.images
    sp.error = !!o.error
    ;(o.root ? this.root : this.openContainer(ts)).add(sp)
  }

  /** A whole span measured by the format (e.g. tool with start+duration), outside the tool map. */
  span(kind: Span["kind"], name: string, start: number | null, end: number | null, attrs: any = {}) {
    this.touch(end ?? start)
    const sp = new Span(this.nextId(kind), kind, name, start, end)
    sp.attrs = attrs
    this.container(start).add(sp)
    return sp
  }
}

function labelTurn(t: Span) {
  const o = t.attrs.origin
  const tag = o == null || o === "human" || o === "user" ? "" : `[${o}] `
  t.name = `Turn ${t.attrs.index} · ${tag}${promptLabel(t.attrs.prompt ?? "")}`
}

/** Attach a child run (subagent / child session) under the tool call that spawned it. */
export function linkChild(host: Span, child: Span, name?: string) {
  if (name) child.name = name
  if (child.parent !== host) host.add(child)
  host.children.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
}

export { oneLine }
