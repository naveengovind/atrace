/**
 * Plain-text surface: the reference translation of the spec. Every block kind renders here, so other
 * surfaces can fall back to it for a kind they don't know yet (for example a panel older than its worker).
 * Browser-safe.
 */
import type { Block, DetailSpec, RowSpec, RunSpec, Section } from "./spec"

/** One block as text lines. */
export function blockText(b: Block): string[] {
  switch (b.k) {
    case "markdown":
    case "text":
      return b.text.split("\n")
    case "code":
      return b.text.split("\n").map((l, i) => (b.lineNumbers ? `${String(i + (b.firstLine ?? 1)).padStart(4)}  ${l}` : b.prompt ? `${b.prompt} ${l}` : `    ${l}`))
    case "diff":
      return b.patch.split("\n").filter((l) => !/^(---|\+\+\+) /.test(l) && l !== "")
    case "facts":
      return b.rows.map((r) => `${r.label}: ${r.value}`)
    case "image":
      return [`[image ${b.mime}, ${Math.round(b.bytes / 1024)} KB]`]
    case "todo":
      return b.items.map((t) => `${t.state === "done" ? "[x]" : t.state === "doing" ? "[~]" : "[ ]"} ${t.text}`)
    case "links":
      return b.items.map((it) => `→ ${it.label}${it.detail ? `  ${it.detail}` : ""}`)
    case "command":
      return [`${b.name}${b.args ? ` ${b.args}` : ""}`]
    case "heading":
      return [`${b.text}${b.detail ? ` ${b.detail}` : ""}`]
    case "fold":
      return [`▸ ${b.title}`, ...b.blocks.flatMap(blockText).map((l) => `  ${l}`)]
    case "bars": {
      const max = Math.max(0.001, ...b.rows.map((r) => r.value))
      const w = Math.max(...b.rows.map((r) => r.label.length + String(r.count).length + 2))
      return [...(b.note ? [b.note] : []), ...b.rows.map((r) => `${`${r.label} ×${r.count}`.padEnd(w)}  ${"█".repeat(Math.max(1, Math.round((r.value / max) * 24))).padEnd(24)}  ${r.display}${r.failed ? `  ${r.failed} failed` : ""}`)]
    }
    case "more":
      return [`… ${b.hidden.toLocaleString("en-US")} more ${b.unit}`]
    default: {
      const unknown: never = b
      return [`[unsupported block ${(unknown as { k: string }).k}]`]
    }
  }
}

export function sectionText(s: Section): string[] {
  return [`## ${s.title}${s.note ? ` (${s.note})` : ""}`, ...s.blocks.flatMap((b) => [...blockText(b), ""])]
}

export function detailText(d: DetailSpec): string {
  const lines = [`# ${d.title}${d.subtitle ? `: ${d.subtitle}` : ""}`]
  if (d.facts.length) lines.push(d.facts.map((f) => `${f.label}: ${f.value}`).join(" · "))
  lines.push("")
  for (const s of d.sections) lines.push(...sectionText(s))
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n"
}

export function rowText(r: RowSpec, depth = 0): string {
  const status = r.status ? ` [${r.status.text}]` : ""
  const diff = r.diff ? ` +${r.diff.add} −${r.diff.del}` : ""
  const tag = r.tag ? ` (${r.tag})` : ""
  return `${"  ".repeat(depth)}${r.kids ? "▸" : "·"} ${r.label}${tag}${r.detail ? `  ${r.detail}` : ""}${diff}${status}${r.durText ? `  ${r.durText}` : ""}`
}

export function runText(r: RunSpec): string {
  return [`# ${r.title}`, `${r.agent.label}${r.cwd ? `  ${r.cwd}` : ""}${r.branch ? `  ${r.branch}` : ""}`, r.summary, ...r.notes.map((n) => `Note: ${n}.`)].join("\n") + "\n"
}
