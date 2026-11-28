/** Normalized span tree shared by every agent adapter. Times are epoch seconds (float). */

export type SpanKind = "session" | "turn" | "llm" | "server" | "tool" | "agent" | "hook" | "event"

export interface Usage {
  input: number // uncached input tokens
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
}

export const emptyUsage = (): Usage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 })

export class Span {
  parent: Span | null = null
  children: Span[] = []
  attrs: Record<string, any> = {}
  error = false
  /** started but never finished (still running, interrupted, or crashed) */
  open = false

  constructor(
    public id: string,
    public kind: SpanKind,
    public name: string,
    public start: number | null,
    public end: number | null = null,
  ) {}

  add(child: Span): Span {
    if (child.parent) {
      const i = child.parent.children.indexOf(child)
      if (i >= 0) child.parent.children.splice(i, 1)
    }
    child.parent = this
    this.children.push(child)
    return child
  }

  *walk(): Generator<Span> {
    yield this
    for (const c of this.children) yield* c.walk()
  }

  *ancestors(): Generator<Span> {
    let p = this.parent
    while (p) {
      yield p
      p = p.parent
    }
  }

  subtreeEnd(): number | null {
    let e = this.end ?? this.start
    for (const c of this.children) {
      const ce = c.subtreeEnd()
      if (ce != null && (e == null || ce > e)) e = ce
    }
    return e
  }

  subtreeStart(): number | null {
    let s = this.start
    for (const c of this.children) {
      const cs = c.subtreeStart()
      if (cs != null && (s == null || cs < s)) s = cs
    }
    return s
  }

  get duration(): number | null {
    if (this.start == null || this.end == null) return null
    return Math.max(0, this.end - this.start)
  }

  turn(): Span | null {
    if (this.kind === "turn") return this
    for (const a of this.ancestors()) if (a.kind === "turn") return a
    return null
  }
}

/** Duration to display: containers use their subtree's wall time, running spans tick against `now`. */
export function spanDuration(sp: Span, now?: number | null): number | null {
  if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const s = sp.subtreeStart()
    let e = sp.subtreeEnd()
    if (s == null || e == null) return null
    if (now != null && anyOpen(sp)) e = Math.max(e, now)
    return e - s
  }
  if (sp.open && sp.start != null) return now != null ? now - sp.start : null
  return sp.duration
}

export function anyOpen(sp: Span): boolean {
  for (const x of sp.walk()) if (x.open) return true
  return false
}

export interface Aggregate {
  llm: number
  tool: number
  agent: number
  errors: number
  llmTime: number
  toolTime: number
  tokens: Usage
  models: Map<string, number>
  byTool: Map<string, { n: number; err: number; total: number; max: number; durs: number[] }>
}

export function aggregate(root: Span): Aggregate {
  const a: Aggregate = {
    llm: 0, tool: 0, agent: 0, errors: 0, llmTime: 0, toolTime: 0,
    tokens: emptyUsage(), models: new Map(), byTool: new Map(),
  }
  for (const sp of root.walk()) {
    if (sp.error) a.errors++
    if (sp.kind === "llm") {
      a.llm++
      a.llmTime += sp.duration ?? 0
      const m = sp.attrs.model ?? "?"
      a.models.set(m, (a.models.get(m) ?? 0) + 1)
      const u: Usage | undefined = sp.attrs.usage
      if (u) for (const k of Object.keys(a.tokens) as (keyof Usage)[]) a.tokens[k] += u[k] ?? 0
    } else if (sp.kind === "tool") {
      a.tool++
      const d = sp.duration ?? 0
      a.toolTime += d
      const name = sp.attrs.tool ?? "?"
      let t = a.byTool.get(name)
      if (!t) a.byTool.set(name, (t = { n: 0, err: 0, total: 0, max: 0, durs: [] }))
      t.n++
      t.err += sp.error ? 1 : 0
      t.total += d
      t.max = Math.max(t.max, d)
      t.durs.push(d)
    } else if (sp.kind === "agent") a.agent++
  }
  return a
}
