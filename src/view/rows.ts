/** Tree rows and run headers as specs. */
import { promptLabel, tildify, toolCategory } from "../core/format"
import type { SessionMeta } from "../core/session"
import { aggregate, Span, spanDuration } from "../core/span"
import { diffSize } from "./diffs"
import { capitalize, dur, eventLabel, num, oneLine, plainLine, plural } from "./fmt"
import { SPEC_VERSION, type Icon, type RowSpec, type RunSpec } from "./spec"
import { isQuickHook, kidsOf, soleAgent, type TreeOpts } from "./tree"

export interface RowOpts extends TreeOpts {
  now?: number | null
}

const CAT_ICON: Record<string, Icon> = { shell: "shell", read: "read", edit: "edit", search: "search", web: "web", agent: "agent", plan: "plan", other: "other" }

/** Codex code-mode scripts whose nested calls weren't recorded: name the tools the script calls, and a lone command. */
function scriptLabel(src: string): string {
  const names = [...src.matchAll(/\btools\.(\w+)\s*\(/g)].map((m) => m[1]!)
  const cmds = [...src.matchAll(/\bcmd\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, (_, c: string) => (c === "n" || c === "t" ? " " : c)))
  if (names.length === 1 && cmds.length === 1) return `${names[0]} ${cmds[0]}`
  const counts = new Map<string, number>()
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1)
  return [...counts].map(([k, c]) => (c > 1 ? `${k} ×${c}` : k)).join(", ")
}

const tally = (names: string[]) => {
  const counts = new Map<string, number>()
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1)
  return [...counts].map(([k, c]) => (c > 1 ? `${k} ×${c}` : k)).join(", ")
}

/** A tool call's name and its one-line argument. Code-mode wrappers (Codex exec) are named by what they ran. */
export function toolTitle(sp: Span): [string, string] {
  const name = String(sp.attrs.tool ?? "Tool call")
  const i = sp.name.indexOf(" · ")
  let label = i >= 0 ? sp.name.slice(i + 3) : ""
  const nested = sp.children.filter((c) => c.kind === "tool")
  if (nested.length === 1) {
    const n = nested[0]!, j = n.name.indexOf(" · ")
    label = `${n.attrs.tool ?? "tool"}${j >= 0 ? " " + n.name.slice(j + 3) : ""}`
  } else if (nested.length > 1) label = tally(nested.map((n) => String(n.attrs.tool ?? "tool")))
  else if (/\btools\.\w+\s*\(/.test(label)) {
    const src = typeof sp.attrs.input === "string" ? sp.attrs.input : typeof sp.attrs.input?.input === "string" ? sp.attrs.input.input : label
    label = oneLine(scriptLabel(src), 200) || label
  }
  return [name, label]
}

/** What a context message the agent (not the person) added actually is. */
function injected(text: string): [string, string] {
  const t = text.trim()
  const skill = t.match(/^Base directory for this skill:\s*(\S+)/)
  if (skill) return ["Skill loaded", skill[1]!.split("/").filter(Boolean).pop() ?? ""]
  const cmd = t.match(/^#\s+(\/[\w:-]+)/)
  if (cmd) return ["Command instructions", cmd[1]!]
  const img = t.match(/^\[Image(?: #\d+)?:\s*source:\s*([^\]\n]+)\]/)
  if (img) return ["Image attached", img[1]!.split("/").pop() ?? ""]
  const tag = t.match(/^<(environment_context|codex_internal_context|user_instructions|system-reminder|permissions instructions)\b[^>]*>/)
  if (tag) return [tag[1] === "environment_context" ? "Environment details" : tag[1] === "user_instructions" ? "Your instructions" : "Context added by the agent", tag[1] === "codex_internal_context" ? (t.match(/source="([^"]+)"/)?.[1]?.replace(/_/g, " ") ?? "") : ""]
  return ["Added by the agent", oneLine(t, 120)]
}

/** An event's label and detail: who said it, and the gist. */
export function eventTitle(sp: Span): [string, string] {
  const [raw, ...rest] = sp.name.split(" · ")
  if (raw === "injected") return injected(String(sp.attrs.text ?? rest.join(" · ")))
  return [eventLabel(raw ?? ""), rest.join(" · ")]
}

const isContainer = (sp: Span) => sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session"

export function buildRow(sp: Span, o: RowOpts): RowSpec {
  const start = isContainer(sp) ? sp.subtreeStart() : sp.start
  const end = isContainer(sp) ? sp.subtreeEnd() : sp.end
  const d = spanDuration(sp, o.now ?? null)
  const r: RowSpec = {
    id: sp.id, kind: sp.kind, icon: "event", style: "event", label: "",
    kids: kidsOf(sp, o).length, start, end, dur: d, durText: sp.kind === "event" ? "" : dur(d), // an event is an instant
  }
  if (sp.open) r.status = { kind: "running", text: "running" }
  else if (sp.error) {
    const ec = sp.attrs.resultMeta?.exitCode
    r.status = { kind: "failed", text: typeof ec === "number" && ec !== 0 ? `exit ${ec}` : "failed" }
  }
  const u = sp.attrs.usage
  if (sp.kind === "llm") {
    r.icon = "model"
    r.model = String(sp.attrs.model ?? "")
    const say = plainLine((sp.attrs.text ?? []).filter(Boolean).join(" "), 220)
    const thought = plainLine((sp.attrs.thinking ?? []).filter((t: string) => t && !t.startsWith("[")).join(" "), 220)
    if (say) (r.style = "say"), (r.label = say)
    else if (thought) (r.style = "thinking"), (r.label = thought)
    else (r.style = "quiet"), (r.label = `Model call${r.model ? ` (${r.model.split("/").pop()})` : ""}`)
    if (u) r.tokens = { in: (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0), out: u.output ?? 0 }
  } else if (sp.kind === "tool" || sp.kind === "server") {
    const cat = toolCategory(sp.attrs.tool ?? "")
    const [name, label] = toolTitle(sp)
    Object.assign(r, { icon: CAT_ICON[cat] ?? "other", style: "action", label: name, ...(label ? { detail: label } : {}) })
    if (sp.attrs.llm) r.llm = sp.attrs.llm
    if (soleAgent(sp, o)) r.tag = "subagent"
    if (cat === "edit" || /patch/i.test(sp.attrs.tool ?? "")) {
      const ds = diffSize(sp)
      if (ds) r.diff = ds
    }
  } else if (isContainer(sp)) {
    const g = aggregate(sp)
    r.tokens = { in: g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite, out: g.tokens.output }
    r.counts = { steps: g.llm, tools: g.tool, errors: g.errors }
    if (sp.kind === "turn") {
      r.index = sp.attrs.index
      Object.assign(r, { icon: "turn", style: "turn", label: `Turn ${sp.attrs.index}`, detail: promptLabel(sp.attrs.prompt ?? "", 400) || sp.name })
    } else if (sp.kind === "agent") Object.assign(r, { icon: "agent", style: "action", label: "Subagent", detail: sp.name })
    else Object.assign(r, { icon: "session", style: "session", label: sp.name })
  } else if (sp.kind === "hook") Object.assign(r, { icon: "hook", style: "quiet", label: sp.name.replace(/^hook · /, "Hook: ") })
  else {
    const raw = sp.name.split(" · ")[0] ?? ""
    const [label, detail] = eventTitle(sp)
    Object.assign(r, { icon: /^(human|user|message)/.test(raw) ? "user" : "event", style: "event", label, ...(detail ? { detail } : {}) })
  }
  return r
}

export interface AgentInfo {
  id: string
  label: string
  color: string
}

/** The header of a run: what it was, one summary sentence, caveats, and its turns. */
export function buildRun(root: Span, meta: SessionMeta, agent: AgentInfo, o: RowOpts): RunSpec {
  const g = aggregate(root)
  const wall = spanDuration(root, o.now ?? null)
  const tokIn = g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite
  const summary = [
    `${plural(g.llm, "model call")} and ${plural(g.tool, "tool call")}${g.agent ? `, ${plural(g.agent, "subagent")}` : ""}${wall ? ` over ${dur(wall)}` : ""}`,
    tokIn || g.tokens.output ? `${num(tokIn)} tokens in, ${num(g.tokens.output)} out` : "",
    g.errors ? plural(g.errors, "failure") : "",
  ].filter(Boolean).join(". ") + "."
  const turns = root.children.filter((c) => c.kind === "turn")
  return {
    v: SPEC_VERSION, type: "run",
    title: meta.title, agent,
    ...(meta.cwd ? { cwd: tildify(meta.cwd) } : {}), ...(meta.branch ? { branch: meta.branch } : {}),
    summary,
    notes: (meta.notes ?? []).map((n) => capitalize(n.trim()).replace(/\.$/, "")),
    turns: turns.map((t) => ({
      id: t.id, index: t.attrs.index, label: promptLabel(t.attrs.prompt ?? "", 120),
      start: t.subtreeStart(), dur: spanDuration(t, o.now ?? null), failed: aggregate(t).errors > 0, running: [...t.walk()].some((x) => x.open),
    })),
    quickHooks: [...root.walk()].filter(isQuickHook).length,
    root: buildRow(root, o),
  }
}

