// Runs under Bun or Node: discover + open every session and print counts (parity check across runtimes).
import { ADAPTERS } from "../src/adapters"
const out: Record<string, any> = {}
for (const a of ADAPTERS) {
  let sessions = 0, spans = 0, errors = 0
  for (const r of a.discover()) {
    sessions++
    try { const h = a.open(r); h.poll(); for (const _ of h.root.walk()) spans++ } catch { errors++ }
  }
  out[a.id] = { sessions, spans, errors }
}
console.log(JSON.stringify(out))
