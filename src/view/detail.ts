/** One step's detail as a DetailSpec: title, facts and sections, the same on every surface. */
import { toolCategory, type ImageRef } from "../core/format"
import { sniffLang } from "../core/lang"
import { aggregate, Span, spanDuration, type Usage } from "../core/span"
import { Assets, callSummary, code, FULL, messageBlocks, PREVIEW, promptBlocks, prose, toolInputBlocks, toolOutputBlocks, type Ctx } from "./blocks"
import { diffSize } from "./diffs"
import { capitalize, clock, dur, eventLabel, num, plural } from "./fmt"
import { SPEC_VERSION, type Block, type DetailSpec, type Fact, type Icon, type Section, type SectionId } from "./spec"
import { eventTitle, toolTitle } from "./rows"

export interface DetailOpts {
  now?: number | null
  /** no size limits */
  full?: boolean
  /** the raw record as JSON instead of the readable view */
  raw?: boolean
}

export interface DetailBuild {
  spec: DetailSpec
  /** image bytes by the asset key the spec's image blocks carry */
  assets: Map<string, ImageRef>
}

const sec = (id: SectionId, title: string, blocks: Block[], o: Partial<Pick<Section, "note" | "tone" | "collapse">> = {}): Section => ({
  id, title, blocks, collapse: o.collapse ?? "none", ...(o.note ? { note: o.note } : {}), ...(o.tone ? { tone: o.tone } : {}),
})

const INPUT_TITLE: Record<string, string> = { shell: "Command", read: "File", edit: "Change", search: "Search", web: "Request", agent: "Task", plan: "Plan", other: "Arguments" }

export function buildDetail(sp: Span, o: DetailOpts = {}): DetailBuild {
  const now = o.now ?? null
  const cx: Ctx = { L: o.full ? FULL : PREVIEW, assets: new Assets(sp.id) }
  const sections = o.raw ? [sec("raw", "Raw record", [{ k: "code", text: rawJson(sp, now, !!o.full), lang: "json" }])] : readable(sp, cx)
  const [title, subtitle] = titles(sp)
  const truncated = sections.some(function cut(s: { blocks: Block[] }): boolean {
    return s.blocks.some((b) => b.k === "more" || (b.k === "fold" && cut(b)))
  })
  const spec: DetailSpec = {
    v: SPEC_VERSION, type: "detail", span: { id: sp.id, kind: sp.kind },
    title, ...(subtitle ? { subtitle } : {}), facts: facts(sp, now), sections, truncated,
  }
  return { spec, assets: cx.assets.map }
}

// ------------------------------------------------------------------ header

function titles(sp: Span): [string, string] {
  if (sp.kind === "llm") {
    const said = (sp.attrs.text ?? []).some(Boolean)
    return ["Model call", !said && (sp.attrs.thinking ?? []).some(Boolean) ? "Thinking" : ""]
  }
  if (sp.kind === "tool" || sp.kind === "server") return toolTitle(sp)
  if (sp.kind === "turn") return [`Turn ${sp.attrs.index}`, ""]
  if (sp.kind === "agent") return ["Subagent", sp.name]
  if (sp.kind === "session") return ["Whole session", ""]
  if (sp.kind === "hook") return ["Hook", sp.name.replace(/^hook · /, "")]
  return eventTitle(sp)
}

function facts(sp: Span, now: number | null): Fact[] {
  const f: Fact[] = []
  const d = spanDuration(sp, now)
  if (d != null && sp.kind !== "event") f.push({ label: "Took", value: dur(d) || "0ms" }) // an event is an instant
  const turn = sp.turn()
  if (turn && sp !== turn && sp.start != null && turn.start != null) f.push({ label: "Started", value: `${dur(sp.start - turn.start) || "0ms"} into turn ${turn.attrs.index}` })
  else if (sp.start != null) f.push({ label: "Started", value: clock(sp.start) })
  if (sp.kind === "llm") {
    const u: Usage | undefined = sp.attrs.usage
    if (u) f.push({ label: "Tokens", value: `${num(u.input + u.cacheRead + u.cacheWrite)} in, ${num(u.output)} out` })
    if (sp.attrs.model) f.push({ label: "Model", value: String(sp.attrs.model).split("/").pop()! })
    if (sp.attrs.timing !== "exact") f.push({ label: "Timing", value: "estimated", tone: "warn" })
  }
  if (sp.kind === "tool" || sp.kind === "server") {
    const ec = sp.attrs.resultMeta?.exitCode
    if (typeof ec === "number") f.push({ label: "Exit code", value: String(ec), tone: ec ? "bad" : "good" })
    if (toolCategory(sp.attrs.tool ?? "") === "edit" || /patch/i.test(sp.attrs.tool ?? "")) {
      const ds = diffSize(sp)
      if (ds) f.push({ label: "Lines", value: `+${ds.add} −${ds.del}` })
    }
  }
  if (sp.kind === "turn" || sp.kind === "agent") {
    const g = aggregate(sp)
    f.push({ label: "Work", value: `${plural(g.llm, "model call")}, ${plural(g.tool, "tool call")}` })
  }
  if (sp.open) f.push({ label: "Status", value: "still running", tone: "warn" })
  if (sp.error) f.push({ label: "Status", value: "failed", tone: "bad" })
  return f
}

// ------------------------------------------------------------------ sections

function readable(sp: Span, cx: Ctx): Section[] {
  if (sp.kind === "llm") return generation(sp, cx)
  if (sp.kind === "tool" || sp.kind === "server") return tool(sp, cx)
  if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") return container(sp, cx)
  if (sp.kind === "hook") return hook(sp, cx)
  return [sec("message", "Message", messageBlocks(sp.attrs.text ?? "", sp.attrs.images, cx))]
}

function generation(sp: Span, cx: Ctx): Section[] {
  const out: Section[] = []
  const th = (sp.attrs.thinking ?? []).filter(Boolean).join("\n\n")
  if (th) out.push(sec("reasoning", "Reasoning", prose(th, cx.L, { tone: "muted", italic: true }), { collapse: th.length < 700 ? "open" : "closed" }))
  const tx = (sp.attrs.text ?? []).filter(Boolean).join("\n\n")
  if (tx) out.push(sec("response", "Response", prose(tx, cx.L)))
  const sibs = sp.parent?.children ?? []
  const calls = sibs.filter((c) => c.kind === "tool" && c.attrs.llm === sp.id)
  const server = sp.children.filter((c) => c.kind === "server")
  if (calls.length || server.length) {
    const items = [...calls, ...server].map((c) => {
      const [name, detail] = toolTitle(c) // same naming as the tree row
      return { label: c.kind === "server" ? `${name} (server)` : name, detail, action: { do: "select" as const, span: c.id }, ...(c.error ? { tone: "bad" as const } : {}) }
    })
    out.push(sec("calls", "Tool calls", [{ k: "links", items }]))
  }
  if (sp.attrs.error) out.push(sec("error", "Error", [{ k: "code", text: String(sp.attrs.error), tone: "bad", wrap: true }], { tone: "bad" }))
  if (!th && !tx && !calls.length && !server.length && !sp.attrs.error) out.push(sec("response", "Response", [{ k: "text", text: "(no recorded output)", tone: "muted", italic: true }]))

  // what it received: the prompt (first call of a turn) and the tool results / messages since the previous call
  const idx = sibs.indexOf(sp)
  const prior: Span[] = []
  for (let j = idx - 1; j >= 0; j--) {
    const c = sibs[j]!
    if (c.kind === "llm") break
    prior.unshift(c)
  }
  const folds: Block[] = []
  const parent = sp.parent
  if (!sibs.slice(0, idx).some((c) => c.kind === "llm") && parent?.attrs.prompt) folds.push({ k: "fold", title: "Your prompt", open: false, blocks: promptBlocks(parent.attrs.prompt, cx, parent.attrs.images) })
  for (const c of prior) {
    if (c.kind === "tool") {
      const s = callSummary(c)
      const text = String(c.attrs.output ?? (c.open ? "(still running)" : ""))
      const blocks = code(text || "(no output)", { ...cx.L, code: Math.min(cx.L.code, 12) }, { ...(c.error ? { tone: "bad" as const } : {}), ...(sniffLang(text) ? { lang: sniffLang(text) } : {}) })
      for (const img of c.attrs.images ?? []) blocks.push(cx.assets.add(img))
      folds.push({ k: "fold", title: `${s.name}${s.summary ? " · " + s.summary : ""}`, open: false, ...(c.error ? { tone: "bad" as const } : {}), blocks })
    } else if (c.kind === "event") {
      folds.push({ k: "fold", title: eventLabel(c.name.split(" · ")[0] ?? "message"), open: false, blocks: messageBlocks(c.attrs.text ?? "", c.attrs.images, cx, { tone: "muted", L: { ...cx.L, text: 1500 } }) })
    }
  }
  if (folds.length === 1 && folds[0]!.k === "fold" && folds[0]!.title === "Your prompt") folds[0] = { ...folds[0]!, open: true }
  if (folds.length) out.push(sec("context", "What it received", folds, { ...(folds.length > 1 ? { note: `${folds.length} items` } : {}) }))

  const u: Usage | undefined = sp.attrs.usage
  const rows: Fact[] = []
  const add = (label: string, v: any, tone?: Fact["tone"]) => v != null && v !== "" && v !== 0 && rows.push({ label, value: typeof v === "number" ? v.toLocaleString("en-US") : String(v), ...(tone ? { tone } : {}) })
  add("Model", sp.attrs.model, "accent")
  add("Input tokens", u?.input); add("Cache read", u?.cacheRead); add("Cache write", u?.cacheWrite)
  add("Output tokens", u?.output); add("Reasoning tokens", u?.reasoning)
  add("Stop reason", sp.attrs.stopReason)
  add("Thinking time", sp.attrs.thinkingMs ? dur(sp.attrs.thinkingMs / 1000) : undefined)
  add("Timing", sp.attrs.timing === "exact" ? "exact (request start recorded)" : "inferred from the previous event")
  for (const k of ["effort", "querySource", "advisor", "requestId", "agentName", "cost"]) add(capitalize(k), sp.attrs[k])
  out.push(sec("meta", "Details", [{ k: "facts", rows }], { collapse: "closed" }))
  return out
}

function tool(sp: Span, cx: Ctx): Section[] {
  const input = toolInputBlocks(sp, cx)
  const cat = toolCategory(sp.attrs.tool ?? "")
  const out: Section[] = [
    // a call with no arguments (the advisor) gets no empty "Arguments" heading
    ...(input.length ? [sec("input", input.some((b) => b.k === "diff") ? "Change" : INPUT_TITLE[cat] ?? "Arguments", input)] : []),
    sp.error ? sec("output", "Failed", toolOutputBlocks(sp, cx), { tone: "bad" }) : sec("output", "Output", toolOutputBlocks(sp, cx)),
  ]
  const rows: Fact[] = []
  const shown = String(sp.attrs.output ?? "")
  for (const [k, v] of Object.entries(sp.attrs.resultMeta ?? {})) {
    if (v === "" || v == null || v === false || rows.length >= 12) continue
    if (/^(prompt|oldString|newString|old_string|new_string|content|originalFile|structuredPatch|filePath|file_path)$/.test(k)) continue
    const sv = String(v)
    if (sv.length > 200 || sv.includes("\n") || (shown && shown.includes(sv) && sv.length > 20)) continue // already shown above
    rows.push({ label: k, value: sv })
  }
  if (typeof sp.attrs.error === "string") rows.push({ label: "Error", value: sp.attrs.error, tone: "bad" })
  rows.push({ label: "Call id", value: sp.id.length < 80 ? sp.id : sp.id.slice(0, 77) + "…" })
  rows.push({ label: "Duration", value: `${dur(sp.duration) || "unknown"} (wall time, includes approval waits)` })
  out.push(sec("meta", "Details", [{ k: "facts", rows }], { collapse: "closed" }))
  return out
}

function finalText(sp: Span): string | undefined {
  const llms = [...sp.walk()].filter((x) => x.kind === "llm" && x.turn() === sp.turn())
  for (let i = llms.length - 1; i >= 0; i--) {
    const t = (llms[i]!.attrs.text ?? []).filter(Boolean).join("\n\n")
    if (t) return t
  }
  return undefined
}

const CAT_ICON: Record<string, Icon> = { shell: "shell", read: "read", edit: "edit", search: "search", web: "web", agent: "agent", plan: "plan", other: "other" }

function container(sp: Span, cx: Ctx): Section[] {
  const out: Section[] = []
  const agent = sp.kind === "agent"
  if (sp.attrs.prompt) out.push(sec("prompt", agent ? "Task it was given" : "Prompt", promptBlocks(sp.attrs.prompt, cx, sp.attrs.images)))
  if (sp.kind !== "session") {
    const ft = finalText(sp)
    if (ft) out.push(sec("final", agent ? "What it reported" : "Final response", prose(ft, cx.L)))
  }
  const g = aggregate(sp)
  const wall = spanDuration(sp)
  const bars = [
    { label: "Model", count: g.llm, value: g.llmTime, display: dur(g.llmTime), icon: "model" as Icon },
    ...[...g.byTool].sort((a, b) => b[1].total - a[1].total).slice(0, 9)
      .map(([name, t]) => ({ label: name, count: t.n, value: t.total, display: dur(t.total) || "0ms", icon: CAT_ICON[toolCategory(name)] ?? "other", ...(t.err ? { failed: t.err } : {}) })),
  ].filter((r) => r.count)
  // no recorded timing (some agents, remote conversations): bars of zeros say nothing
  if (bars.length && bars.some((b) => b.value > 0)) out.push(sec("breakdown", "Where the time went", [{ k: "bars", note: `Summed time per kind of work. Calls can overlap, so this can exceed the wall time of ${dur(wall) || "—"}.`, rows: bars }]))

  const m = sp.attrs.agentMeta ?? {}
  const rows: Fact[] = []
  const add = (label: string, v: any, tone?: Fact["tone"]) => v != null && v !== "" && rows.push({ label, value: String(v), ...(tone ? { tone } : {}) })
  add("Agent type", m.agentType ?? sp.attrs.agentType, "accent"); add("Description", m.description); add("Agent id", sp.attrs.agentId)
  if (sp.attrs.fork) add("Fork", "yes (inherits the parent's context)")
  add("Origin", sp.attrs.origin)
  if (sp.attrs.reportedDurationMs != null) add("Reported", `${dur(sp.attrs.reportedDurationMs / 1000)} (agent's own timer)`)
  if (sp.attrs.interrupted) add("Interrupted", "yes", "warn")
  add("Model calls", `${g.llm}, ${dur(g.llmTime) || "0ms"} in total`); add("Tool calls", `${g.tool}, ${dur(g.toolTime) || "0ms"} in total`)
  add("Tokens", `${num(g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite)} in, ${num(g.tokens.output)} out`)
  add("Models", [...g.models].map(([k, n]) => `${k} ×${n}`).join(", "))
  out.push(sec("meta", "Details", [{ k: "facts", rows }], { collapse: "closed" }))
  return out
}

function hook(sp: Span, cx: Ctx): Section[] {
  const h = sp.attrs.hook
  const b: Block[] = []
  if (h?.command) b.push({ k: "heading", text: "Command" }, ...code(h.command, cx.L, { wrap: true, lang: "bash" }))
  for (const k of ["stdout", "stderr", "content"]) if (h?.[k] && String(h[k]).trim() && String(h[k]).trim() !== "{}") b.push({ k: "heading", text: capitalize(k) }, ...code(String(h[k]), cx.L, { wrap: true }))
  for (const i of sp.attrs.hooks ?? []) b.push({ k: "heading", text: dur((i.durationMs ?? 0) / 1000) || "0ms" }, ...code(String(i.command ?? ""), cx.L, { wrap: true, lang: "bash" }))
  return [
    sec("hook", "Hook", b.length ? b : [{ k: "text", text: "(nothing recorded)", tone: "muted", italic: true }]),
    sec("meta", "Details", [{ k: "facts", rows: [{ label: "Event", value: String(h?.hookEvent ?? "") }, { label: "Exit code", value: String(h?.exitCode ?? "") }] }], { collapse: "closed" }),
  ]
}

// ------------------------------------------------------------------ raw

/** The record as JSON (never includes image bytes). */
export function rawJson(sp: Span, now: number | null, full: boolean): string {
  const clipStr = (v: any): any => {
    if (typeof v === "string") return full || v.length <= 600 ? v : v.slice(0, 600) + `… (${v.length.toLocaleString("en-US")} chars)`
    if (Array.isArray(v)) return v.map(clipStr)
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipStr(x)]))
    return v
  }
  const { images, ...attrs } = sp.attrs
  const end = sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? sp.subtreeEnd() : sp.end
  return JSON.stringify({
    id: sp.id, type: sp.kind, name: sp.name,
    startTime: sp.start != null ? new Date(sp.start * 1000).toISOString() : null,
    endTime: end != null ? new Date(end * 1000).toISOString() : null,
    latency: spanDuration(sp, now), level: sp.error ? "ERROR" : sp.open ? "RUNNING" : "DEFAULT",
    children: sp.children.length,
    attributes: clipStr(attrs),
    ...(images?.length ? { images: images.map((i: ImageRef) => ({ mime: i.mime, bytes: Math.floor((i.b64.length * 3) / 4) })) } : {}),
  }, null, 2)
}
