/** Largest serialized answer per handler over every span of every session (Orca caps answers at 1 MiB). */
import { ADAPTERS } from "../src/adapters"
import * as svc from "../src/orca/service"
let maxDetail = { n: 0, at: "" }, maxFull = { n: 0, at: "" }, maxKids = { n: 0, at: "" }, maxOpen = { n: 0, at: "" }, errs = 0
const list = JSON.stringify(svc.listSessions()).length
for (const a of ADAPTERS) for (const r of a.discover()) {
  const ot = JSON.stringify(svc.openTrace({ agent: r.agent, id: r.id })).length
  if (ot > maxOpen.n) maxOpen = { n: ot, at: `${r.agent}:${r.id}` }
  const h = a.open(r); h.poll()
  for (const sp of h.root.walk()) {
    try {
      if (sp.children.length) { const k = JSON.stringify(svc.children({ agent: r.agent, id: r.id, span: sp.id })).length; if (k > maxKids.n) maxKids = { n: k, at: `${r.agent}:${r.id} ${sp.kind}` } }
      const d = JSON.stringify(svc.detail({ agent: r.agent, id: r.id, span: sp.id })).length
      if (d > maxDetail.n) maxDetail = { n: d, at: `${r.agent}:${r.id} ${sp.kind} ${sp.attrs.tool ?? ""}` }
      if (sp.kind === "tool" || sp.kind === "llm") { const f = JSON.stringify(svc.detail({ agent: r.agent, id: r.id, span: sp.id, full: true })).length; if (f > maxFull.n) maxFull = { n: f, at: `${r.agent}:${r.id} ${sp.attrs.tool ?? sp.kind}` } }
    } catch (e: any) { if (errs++ < 3) console.log("ERR", r.agent, r.id.slice(0, 8), e.message) }
  }
}
console.log(JSON.stringify({ list, maxOpen, maxKids, maxDetail, maxFull, errs }, null, 1))
