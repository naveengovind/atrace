/** Parse every session from every agent and report invariant violations. */
import { ADAPTERS } from "../src/adapters"
const only = process.argv[2]?.split(",")
for (const a of ADAPTERS) {
  if (only && !only.includes(a.id)) continue
  const t0 = performance.now()
  let refs
  try { refs = a.discover() } catch (e: any) { console.log(`${a.id}: DISCOVER FAILED ${e.message}`); continue }
  const tDisc = performance.now() - t0
  let ok = 0, exc: string[] = [], neg = 0, noTurns: string[] = [], noLlm: string[] = [], spans = 0, open = 0
  for (const r of refs) {
    try {
      const h = a.open(r); h.poll()
      const all = [...h.root.walk()]
      spans += all.length
      if (all.some((s) => s.start != null && s.end != null && s.end < s.start - 0.001)) neg++
      open += all.filter((s) => s.open).length
      const turns = h.root.children.filter((c) => c.kind === "turn").length
      if (!turns) noTurns.push(r.id.slice(0, 12))
      else if (!all.some((s) => s.kind === "llm")) noLlm.push(r.id.slice(0, 12))
      ok++
    } catch (e: any) { exc.push(`${r.id.slice(0, 12)}: ${String(e?.message ?? e).slice(0, 100)}`) }
  }
  console.log(`${a.id.padEnd(11)} sessions=${refs.length} ok=${ok} exceptions=${exc.length} end<start=${neg} openSpans=${open} spans=${spans} noTurns=${noTurns.length} noLLM=${noLlm.length} discover=${tDisc.toFixed(0)}ms total=${(performance.now() - t0).toFixed(0)}ms`)
  for (const e of exc.slice(0, 4)) console.log("    EXC", e)
  if (noTurns.length) console.log("    noTurns e.g.", noTurns.slice(0, 5).join(" "))
  if (noLlm.length) console.log("    noLLM e.g.", noLlm.slice(0, 5).join(" "))
}
