/**
 * The spec layer over every span of every session: builders never throw, building twice gives the same
 * spec (deterministic), specs survive a JSON round-trip (plain data), the validator accepts them, and the
 * text surface renders every block. Also checks the prompt rule: the person's words survive a long paste.
 */
/** First path where two values differ, or null. */
function firstDiff(a: any, b: any, at = ""): string | null {
  if (Object.is(a, b)) return null
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return `${at}: ${JSON.stringify(a)?.slice(0, 80)} vs ${JSON.stringify(b)?.slice(0, 80)}`
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (k in a !== k in b) return `${at}.${k}: present on one side only (${k in a ? "first" : "second"})`
    const d = firstDiff(a[k], b[k], `${at}.${k}`)
    if (d) return d
  }
  return null
}
function deepStrictEqual(a: any, b: any, what = "") {
  const d = firstDiff(a, b)
  if (d) throw new Error(`${what} differs at ${d}`)
}
import { ADAPTERS } from "../src/adapters"
import { buildDetail } from "../src/view/detail"
import { buildRow, buildRun } from "../src/view/rows"
import { detailText, rowText, runText } from "../src/view/text"
import { checkDetail, checkRow, checkRun } from "../src/view/validate"
import { promptBlocks, Assets, PREVIEW } from "../src/view/blocks"

const problems: string[] = []
const note = (s: string) => problems.length < 20 && problems.push(s)
const kinds = new Map<string, number>()
let spans = 0, sessions = 0
const sample = Number(process.env.SAMPLE ?? 0) // >0: only the first N sessions per agent

for (const a of ADAPTERS) {
  const refs = a.discover()
  for (const r of sample ? refs.slice(0, sample) : refs) {
    sessions++
    const h = a.open(r)
    h.poll()
    try {
      const run = buildRun(h.root, h.meta(), { id: a.id, label: a.label, color: a.color }, { hooks: false })
      for (const e of checkRun(run)) note(`${a.id}:${r.id} run ${e}`)
      runText(run)
    } catch (e: any) { note(`${a.id}:${r.id} run threw ${e.message}`) }
    for (const sp of h.root.walk()) {
      spans++
      const at = `${a.id}:${r.id.slice(0, 12)} ${sp.kind} ${sp.id.slice(0, 40)}`
      try {
        for (const opts of [{}, { full: true }, { raw: true }]) {
          const one = buildDetail(sp, opts), two = buildDetail(sp, opts)
          deepStrictEqual(one.spec, two.spec, "rebuild")
          deepStrictEqual(JSON.parse(JSON.stringify(one.spec)), one.spec, "json round-trip")
          for (const e of checkDetail(one.spec)) note(`${at} ${e}`)
          detailText(one.spec)
          for (const s of one.spec.sections) {
            const walk = (bs: any[]) => { for (const b of bs) { kinds.set(b.k, (kinds.get(b.k) ?? 0) + 1); if (b.k === "fold") walk(b.blocks) } }
            walk(s.blocks)
          }
          for (const s of one.spec.sections) for (const b of s.blocks) if (b.k === "image" && !one.assets.has(b.asset)) note(`${at} image asset missing`)
        }
        const row = buildRow(sp, { hooks: false })
        deepStrictEqual(buildRow(sp, { hooks: false }), row, "row rebuild")
        deepStrictEqual(JSON.parse(JSON.stringify(row)), row, "row json")
        for (const e of checkRow(row)) note(`${at} ${e}`)
        rowText(row)
      } catch (e: any) { note(`${at} threw ${e.message?.slice(0, 200)}`) }
    }
  }
}

// a long paste must not push the person's words out of the preview
const paste = "x".repeat(20000)
const pb = promptBlocks(`<pasted_content id="a">${paste}</pasted_content id="a">\n\ncan you build this`, { L: PREVIEW, assets: new Assets("t") })
if (!pb.some((b) => b.k === "markdown" && b.text.includes("can you build this"))) note("prompt: own words lost after a long paste")
if (!pb.some((b) => b.k === "fold" && b.title.startsWith("Pasted text"))) note("prompt: paste not folded")
const cmd = promptBlocks("<command-message>loop</command-message>\n<command-name>/loop</command-name>\n<command-args>test it</command-args>", { L: PREVIEW, assets: new Assets("t") })
if (!(cmd[0]?.k === "command" && cmd[0].name === "/loop" && cmd[0].args === "test it")) note("prompt: slash command not recognized")

console.log(JSON.stringify({ sessions, spans, blockKinds: Object.fromEntries([...kinds].sort()), problems: problems.length }))
for (const p of problems) console.log("  ", p)
if (problems.length) process.exit(1)
