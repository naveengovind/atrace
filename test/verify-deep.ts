/** Deeper checks: implausible durations, subagent linking, and render functions over every span. */
import { ADAPTERS } from "../src/adapters"
import { rowLine, buildRows } from "../src/ui/tree"
import { detailHeader } from "../src/ui/detail"
import { observationCards, observationJson } from "../src/ui/blocks"
import { fmtDur } from "../src/core/format"
const only = process.argv[2]?.split(",")
for (const a of ADAPTERS) {
  if (only && !only.includes(a.id)) continue
  let longLlm: string[] = [], beforeTurn: string[] = [], agents = 0, renderErr: string[] = [], longest = { d: 0, s: "" }
  for (const r of a.discover()) {
    const h = a.open(r); h.poll()
    const st = { expanded: new Set<string>(), showHooks: true, zoom: h.root }
    for (const sp of h.root.walk()) {
      if (sp.children.length) st.expanded.add(sp.id)
      if (sp.kind === "agent") agents++
      if (sp.kind === "llm" && (sp.duration ?? 0) > 600) longLlm.push(`${r.id.slice(0, 10)} ${fmtDur(sp.duration)} [${sp.attrs.timing}]`)
      const t = sp.turn()
      if (sp.kind === "llm" && t && t.start != null && sp.start != null && sp.start < t.start - 1) beforeTurn.push(`${r.id.slice(0, 10)} llm starts ${fmtDur(t.start - sp.start)} before its turn`)
      if (sp.kind === "turn" && sp.subtreeStart() != null && sp.subtreeEnd() != null) { const d = sp.subtreeEnd()! - sp.subtreeStart()!; if (d > longest.d) longest = { d, s: `${r.id.slice(0, 10)} ${sp.name.slice(0, 50)}` } }
    }
    try {
      const rows = buildRows(st)
      for (const row of rows) { rowLine(row, st, 80, { selected: false, match: false, now: null, maxTurn: 60, mode: "tree", laneW: 0 }); rowLine(row, st, 100, { selected: true, match: false, now: null, maxTurn: 60, mode: "timeline", laneW: 50 }); detailHeader(row.sp, 70, null, "preview"); observationCards(row.sp, null, false); observationJson(row.sp, null, false) }
    } catch (e: any) { renderErr.push(`${r.id.slice(0, 10)}: ${e.message}`) }
  }
  console.log(`${a.id.padEnd(11)} llm>10m=${longLlm.length} llmBeforeTurn=${beforeTurn.length} agentSpans=${agents} renderErrors=${renderErr.length} longestTurn=${fmtDur(longest.d)} (${longest.s})`)
  for (const x of [...longLlm.slice(0, 3), ...beforeTurn.slice(0, 3), ...renderErr.slice(0, 3)]) console.log("    ", x)
}
