/**
 * Tree consistency over every session of every agent, as the Orca panel sees it:
 * - a row's caret count (kids) equals what expanding it returns, and kids > 0 always yields rows
 * - every span reveals to a row that exists in its parent's loaded rows, along an unbroken path
 */
import { ADAPTERS } from "../src/adapters"
import * as svc from "../src/orca/service"

const bad: string[] = []
const note = (s: string) => bad.length < 15 && bad.push(s)
let rows = 0, reveals = 0, beyond = 0, sessions = 0
for (const hooks of [false, true]) {
  for (const a of ADAPTERS) {
    const refs = a.discover()
    for (const r of hooks ? refs.slice(0, 15) : refs) {
      sessions++
      const ses = { agent: r.agent, id: r.id }
      const ot = svc.openTrace(ses)
      const all = (span: string) => {
        const first = svc.children({ ...ses, span, hooks, limit: 2000 })
        const out = [...first.rows]
        while (out.length < first.total) out.push(...svc.children({ ...ses, span, hooks, offset: out.length, limit: 2000 }).rows)
        return { total: first.total, rows: out }
      }
      const shown = new Set<string>()
      const stack = [ot.run.root.id]
      while (stack.length) {
        const id = stack.pop()!
        const k = all(id)
        if (k.rows.length !== k.total) note(`${r.agent}:${r.id} ${id} total=${k.total} got=${k.rows.length}`)
        for (const row of k.rows) {
          rows++
          shown.add(row.id)
          if (row.kids) {
            const sub = svc.children({ ...ses, span: row.id, hooks, limit: 1 })
            if (sub.total !== row.kids || sub.rows.length === 0) note(`${r.agent}:${r.id} caret ${row.kind} ${row.label.slice(0, 40)} kids=${row.kids} total=${sub.total}`)
            stack.push(row.id)
          }
        }
      }
      for (const id of shown) {
        reveals++
        const rv = svc.reveal({ ...ses, span: id, hooks })
        if (rv.select !== id) { note(`${r.agent}:${r.id} reveal ${id} selected ${rv.select}`); continue }
        if (rv.path[0] !== ot.run.root.id) note(`${r.agent}:${r.id} reveal ${id} path starts ${rv.path[0]}`)
        for (let i = 0; i < rv.path.length; i++) {
          const next = i + 1 < rv.path.length ? rv.path[i + 1] : id
          if (rv.kids[i]!.span !== rv.path[i]) note(`${r.agent}:${r.id} reveal kids misaligned`)
          if (!rv.kids[i]!.rows.some((x: any) => x.id === next)) {
            // the panel pages on with trace.children until it finds the step
            let got = rv.kids[i]!.rows.length, found = false
            while (!found && got < rv.kids[i]!.total) {
              const pg = svc.children({ ...ses, span: rv.path[i]!, hooks, offset: got })
              found = pg.rows.some((x: any) => x.id === next)
              got += pg.rows.length
              if (!pg.rows.length) break
            }
            if (found) beyond++
            else note(`${r.agent}:${r.id} reveal ${id}: ${next} missing under ${rv.path[i]}`)
          }
        }
      }
    }
  }
}
console.log(JSON.stringify({ sessions, rows, reveals, beyondFirstPage: beyond, problems: bad.length }))
for (const b of bad) console.log("  ", b)
