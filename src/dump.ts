import { ADAPTERS } from "./adapters"
import { buildDetail } from "./view/detail"
import { buildRow, buildRun } from "./view/rows"
import { detailText, rowText, runText } from "./view/text"
import { flatten } from "./view/tree"

import { fmtDur } from "./core/format"
import type { SessionHandle } from "./core/session"
import { Span, spanDuration } from "./core/span"

export function axisFor(sp: Span, zoom: Span): [number, number] | null {
  const anchor = zoom.kind !== "session" ? zoom : sp.turn()
  if (!anchor) return null
  const s = anchor.subtreeStart()
  const e = anchor.subtreeEnd()
  if (s == null || e == null) return null
  return [s, Math.max(e, s + 0.001)]
}

function bar(sp: Span, axis: [number, number] | null, w: number): string {
  if (!axis || sp.start == null) return " ".repeat(w)
  const [a0, a1] = axis
  const end = sp.kind === "turn" || sp.kind === "agent" ? (sp.subtreeEnd() ?? sp.start) : (sp.end ?? sp.start)
  let s = Math.floor(((sp.start - a0) / (a1 - a0)) * w)
  let e = Math.floor(((end - a0) / (a1 - a0)) * w + 0.999)
  s = Math.max(0, Math.min(w - 1, s))
  e = Math.max(s + 1, Math.min(w, e))
  return " ".repeat(s) + "█".repeat(e - s) + " ".repeat(w - e)
}

export function dumpText(h: SessionHandle, maxDepth = 99, width = 40): string {
  const out: string[] = []
  const m = h.meta()
  out.push(`# [${h.ref.agent}] ${m.title}`)
  out.push(`# ${typeof h.ref.loc === "string" ? h.ref.loc : JSON.stringify(h.ref.loc)}`)
  out.push(`# cwd=${m.cwd ?? ""} branch=${m.branch ?? ""} ${m.version ?? ""} ${m.model ? "model=" + m.model : ""}`)
  for (const n of m.notes ?? []) out.push(`# note: ${n}`)
  const rec = (sp: Span, depth: number) => {
    if (depth > maxDepth) return
    const d = spanDuration(sp)
    const flags = (sp.error ? "!" : "") + (sp.open ? "…" : "")
    let extra = ""
    if (sp.kind === "llm") {
      const u = sp.attrs.usage
      extra = ` out=${u?.output ?? 0} cr=${u?.cacheRead ?? 0} [${sp.attrs.timing}]`
    }
    out.push(
      `${"  ".repeat(depth)}${sp.kind.padEnd(6)} ${fmtDur(d).padStart(8)}${flags.padEnd(2)} |${bar(sp, axisFor(sp, h.root), width)}| ${sp.name.slice(0, 90)}${extra}`,
    )
    for (const c of sp.children) rec(c, depth + 1)
  }
  for (const c of h.root.children) rec(c, 0)
  return out.join("\n")
}

export function toJson(sp: Span): any {
  return {
    id: sp.id, kind: sp.kind, name: sp.name, start: sp.start, end: sp.end, duration: spanDuration(sp),
    error: sp.error, open: sp.open,
    attrs: sp.attrs.images ? { ...sp.attrs, images: sp.attrs.images.map((i: any) => ({ mime: i.mime, bytes: Math.floor((i.b64.length * 3) / 4) })) } : sp.attrs,
    children: sp.children.map(toJson),
  }
}

// ------------------------------------------------------------------ spec output (the text surface)

/** The run as every surface sees it: header and the fully expanded tree, as text or as spec JSON. */
export function specOut(h: SessionHandle, o: { json: boolean; hooks: boolean; span?: string }): string {
  const a = ADAPTERS.find((x) => x.id === h.ref.agent)!
  const tree = { hooks: o.hooks }
  if (o.span) {
    const sp = [...h.root.walk()].find((s) => s.id === o.span || s.id.startsWith(o.span!))
    if (!sp) throw new Error(`no span ${o.span}`)
    const { spec } = buildDetail(sp)
    return o.json ? JSON.stringify(spec, null, 2) : detailText(spec)
  }
  const run = buildRun(h.root, h.meta(), { id: a.id, label: a.label, color: a.color }, tree)
  const all = new Set<string>()
  for (const sp of h.root.walk()) all.add(sp.id)
  const rows = flatten(h.root, all, tree).slice(1).map(({ sp, depth }) => ({ depth: depth - 1, row: buildRow(sp, tree) }))
  if (o.json) return JSON.stringify({ run, rows }, null, 2)
  return runText(run) + "\n" + rows.map(({ row, depth }) => `${rowText(row, depth)}  [${row.id}]`).join("\n")
}
