/** Run the block builder over every span of every session: no exceptions, every diff well-formed, no image bytes in JSON. */
import { ADAPTERS } from "../src/adapters"
import { observationCards, observationJson, validDiff } from "../src/ui/blocks"
function checkDiff(d: string): string | null {
  const lines = d.split("\n")
  let i = lines.findIndex((l) => l.startsWith("@@"))
  if (i < 0) return "no hunk"
  while (i < lines.length) {
    const m = lines[i]!.match(/^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/)
    if (!m) return "bad header: " + lines[i]!.slice(0, 60)
    let o = 0, n = 0
    i++
    while (i < lines.length && !lines[i]!.startsWith("@@") && lines[i] !== "") {
      const c = lines[i]![0]
      if (c === "-") o++
      else if (c === "+") n++
      else { o++; n++ }
      i++
    }
    if (o !== Number(m[2]) || n !== Number(m[4])) return `count mismatch -${m[2]}/${o} +${m[4]}/${n}`
    while (i < lines.length && lines[i] === "") i++
  }
  return null
}
const stats: Record<string, any> = {}
for (const a of ADAPTERS) {
  let spans = 0, exc = 0, diffs = 0, badDiff: string[] = [], images = 0, jsonImg = 0
  for (const r of a.discover()) {
    const h = a.open(r); h.poll()
    for (const sp of h.root.walk()) {
      spans++
      try {
        for (const full of [false, true]) for (const c of observationCards(sp, null, full)) for (const b of c.blocks) {
          if (b.k === "diff") { diffs++; const e = validDiff(b.diff) ? null : checkDiff(b.diff) ?? "invalid"; if (e && badDiff.length < 5) badDiff.push(`${r.id.slice(0, 8)} ${sp.attrs.tool}: ${e}`) }
          if (b.k === "image") images++
        }
        const j = observationJson(sp, null, false)
        if (/"b64"|data:image\//.test(j)) jsonImg++
      } catch (e: any) { if (exc++ < 3) console.log("  EXC", a.id, r.id.slice(0, 8), sp.kind, e.message) }
    }
  }
  console.log(`${a.id.padEnd(11)} spans=${spans} exceptions=${exc} diffs=${diffs} badDiffs=${badDiff.length} imageBlocks=${images} jsonWithImageBytes=${jsonImg}`)
  for (const b of badDiff) console.log("   ", b)
}
