/** Feeding a transcript in arbitrary byte chunks (as a live tail would) must equal parsing it whole. */
import { test, expect } from "bun:test"
import { mkdtempSync, readFileSync, appendFileSync, cpSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { discoverAll, adapterFor } from "../src/adapters"
import { dumpText } from "../src/dump"

const { sessions } = discoverAll(["claude"])
const picks = sessions.filter((s) => s.size > 200_000 && s.size < 8_000_000).slice(0, 4)

for (const ref of picks) {
  test(`chunked == whole: ${ref.id.slice(0, 8)}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "atrace-"))
    const dst = join(dir, ref.loc.split("/").pop())
    const sub = ref.loc.replace(/\.jsonl$/, "") + "/subagents"
    if (existsSync(sub)) cpSync(sub, join(dir, ref.id, "subagents"), { recursive: true })
    const data = readFileSync(ref.loc)
    const live = adapterFor("claude").open({ ...ref, loc: dst })
    // odd chunk sizes, deliberately landing inside multi-byte characters and lines
    let off = 0, k = 0
    while (off < data.length) {
      const n = [7, 1013, 65537, 333331, 4093][k++ % 5]!
      appendFileSync(dst, data.subarray(off, off + n))
      off += n
      live.poll()
    }
    const whole = adapterFor("claude").open(ref)
    whole.poll()
    const strip = (s: string) => s.split("\n").slice(3).join("\n")
    expect(strip(dumpText(live))).toBe(strip(dumpText(whole)))
  })
}
