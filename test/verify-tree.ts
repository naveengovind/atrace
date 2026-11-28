/**
 * Tree consistency over every session of every agent, as every surface sees it (view/tree + view/rows):
 * - a row's caret count (kids) equals the rows expanding it shows
 * - every row's path from the root is an unbroken chain of rows that each list the next
 */
import { ADAPTERS } from "../src/adapters"
import type { Span } from "../src/core/span"
import { buildRow } from "../src/view/rows"
import { kidsOf, pathTo, shownAs } from "../src/view/tree"

const bad: string[] = []
const note = (s: string) => bad.length < 15 && bad.push(s)
let rows = 0, sessions = 0
for (const hooks of [false, true]) {
  for (const a of ADAPTERS) {
    const refs = a.discover()
    for (const r of hooks ? refs.slice(0, 15) : refs) {
      sessions++
      const h = a.open(r)
      h.poll()
      const o = { hooks }
      const stack: Span[] = [h.root]
      while (stack.length) {
        const sp = stack.pop()!
        const kids = kidsOf(sp, o)
        for (const c of kids) {
          rows++
          const row = buildRow(c, o)
          if (row.kids !== kidsOf(c, o).length) note(`${r.agent}:${r.id} ${row.label.slice(0, 40)} kids=${row.kids}`)
          if (shownAs(c, o) !== c) note(`${r.agent}:${r.id} row ${c.id} is folded into another row`)
          const path = pathTo(c, o)
          if (path[0] !== h.root) note(`${r.agent}:${r.id} path to ${c.id} doesn't start at the root`)
          for (let i = 0; i < path.length; i++) {
            const next = i + 1 < path.length ? path[i + 1]! : c
            if (!kidsOf(path[i]!, o).includes(next)) note(`${r.agent}:${r.id} ${next.id} missing under ${path[i]!.id}`)
          }
          if (row.kids) stack.push(c)
        }
      }
    }
  }
}
console.log(JSON.stringify({ sessions, rows, problems: bad.length }))
for (const b of bad) console.log("  ", b)
if (bad.length) process.exit(1)
