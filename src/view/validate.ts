/** Runtime check that a spec matches the schema (tests and surfaces receiving specs over the wire). Browser-safe. */
import { SPEC_VERSION, type Block, type DetailSpec, type RowSpec, type RunSpec } from "./spec"

const TONES = new Set(["default", "muted", "accent", "good", "warn", "bad"])
const ICONS = new Set(["model", "shell", "read", "edit", "search", "web", "agent", "plan", "other", "hook", "event", "user", "turn", "session"])
const SECTIONS = new Set(["reasoning", "response", "calls", "error", "context", "input", "output", "prompt", "final", "breakdown", "hook", "message", "meta", "raw"])
const STYLES = new Set(["say", "thinking", "quiet", "action", "turn", "event", "session"])

type Err = string[]
const isStr = (v: unknown) => typeof v === "string"
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v)
const optTone = (v: unknown) => v === undefined || TONES.has(v as string)

function action(a: any, at: string, e: Err) {
  if (!a || (a.do !== "expand" && !(a.do === "select" && isStr(a.span)))) e.push(`${at}: bad action`)
}

export function checkBlock(b: any, at: string, e: Err): void {
  if (!b || typeof b !== "object") return void e.push(`${at}: not an object`)
  const need = (cond: boolean, what: string) => cond || e.push(`${at} (${b.k}): ${what}`)
  switch (b.k as Block["k"]) {
    case "markdown": case "text": need(isStr(b.text) && optTone(b.tone), "text/tone"); break
    case "code": need(isStr(b.text) && optTone(b.tone) && (b.firstLine === undefined || isNum(b.firstLine)), "text/tone/firstLine"); break
    case "diff": need(isStr(b.patch) && typeof b.lineNumbers === "boolean", "patch/lineNumbers"); break
    case "facts": need(Array.isArray(b.rows) && b.rows.every((r: any) => isStr(r.label) && isStr(r.value) && optTone(r.tone)), "rows"); break
    case "image": need(isStr(b.asset) && isStr(b.mime) && isNum(b.bytes), "asset/mime/bytes"); break
    case "todo": need(Array.isArray(b.items) && b.items.every((t: any) => isStr(t.text) && ["done", "doing", "todo"].includes(t.state)), "items"); break
    case "links":
      need(Array.isArray(b.items) && b.items.every((t: any) => isStr(t.label) && isStr(t.detail) && optTone(t.tone)), "items")
      for (const [i, t] of (b.items ?? []).entries()) if (t.action) action(t.action, `${at}.items[${i}]`, e)
      break
    case "command": need(isStr(b.name) && isStr(b.args), "name/args"); break
    case "heading": need(isStr(b.text) && optTone(b.tone), "text"); break
    case "fold":
      need(isStr(b.title) && typeof b.open === "boolean" && Array.isArray(b.blocks), "title/open/blocks")
      for (const [i, c] of (b.blocks ?? []).entries()) checkBlock(c, `${at}.blocks[${i}]`, e)
      break
    case "bars": need(Array.isArray(b.rows) && b.rows.every((r: any) => isStr(r.label) && isNum(r.count) && isNum(r.value) && isStr(r.display) && ICONS.has(r.icon)), "rows"); break
    case "more": need(isNum(b.hidden) && (b.unit === "lines" || b.unit === "characters"), "hidden/unit"); action(b.action, at, e); break
    default: e.push(`${at}: unknown block kind ${b.k}`)
  }
}

export function checkDetail(d: DetailSpec): string[] {
  const e: Err = []
  if (d.v !== SPEC_VERSION || d.type !== "detail") e.push("version/type")
  if (!isStr(d.title) || !Array.isArray(d.facts) || !Array.isArray(d.sections)) e.push("title/facts/sections")
  for (const f of d.facts ?? []) if (!isStr(f.label) || !isStr(f.value) || !optTone(f.tone)) e.push(`fact ${f.label}`)
  for (const [i, s] of (d.sections ?? []).entries()) {
    if (!SECTIONS.has(s.id) || !isStr(s.title) || !["none", "open", "closed"].includes(s.collapse) || !optTone(s.tone)) e.push(`sections[${i}] header`)
    for (const [j, b] of s.blocks.entries()) checkBlock(b, `sections[${i}].blocks[${j}]`, e)
  }
  return e
}

export function checkRow(r: RowSpec): string[] {
  const e: Err = []
  if (!isStr(r.id) || !isStr(r.label) || !ICONS.has(r.icon) || !STYLES.has(r.style) || !isNum(r.kids) || !isStr(r.durText)) e.push(`row ${r.id}: fields`)
  for (const k of ["start", "end", "dur"] as const) if (r[k] !== null && !isNum(r[k])) e.push(`row ${r.id}: ${k}`)
  if (r.status && !["running", "failed"].includes(r.status.kind)) e.push(`row ${r.id}: status`)
  return e
}

export function checkRun(r: RunSpec): string[] {
  const e: Err = []
  if (r.v !== SPEC_VERSION || r.type !== "run" || !isStr(r.title) || !isStr(r.summary) || !Array.isArray(r.turns) || !isNum(r.quickHooks)) e.push("run fields")
  return [...e, ...checkRow(r.root)]
}
