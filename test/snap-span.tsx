/** Render the observation panel for one span: bun test/snap-span.tsx <out.json> <agent> <session-prefix> <tool-or-kind> [nth] [width] [height] */
import { testRender } from "@opentui/react/test-utils"
import { act, createRef } from "react"
import { writeFileSync } from "node:fs"
import type { ScrollBoxRenderable } from "@opentui/core"
import { adapterFor } from "../src/adapters"
import { DetailView, spanSig } from "../src/ui/DetailView"
const origErr = console.error
console.error = (...a: any[]) => { if (!String(a[0]).includes("not wrapped in act")) origErr(...a) }
const [out, agent, sid, what, nth = "0", W = "110", H = "60", tab = "preview"] = Bun.argv.slice(2)
const a = adapterFor(agent as any)
const ref = a.discover().find((r) => r.id.startsWith(sid!))!
const h = a.open(ref); h.poll()
const pred = (s: any) => what!.startsWith("text:") ? JSON.stringify([s.attrs.input, s.attrs.text, s.attrs.prompt]).includes(what!.slice(5))
  : what === "images" ? !!s.attrs.images?.length : s.kind === what || s.attrs.tool === what
const sp = [...h.root.walk()].filter(pred)[Number(nth)]
if (!sp) throw new Error("no span " + what)
const sref = createRef<ScrollBoxRenderable>()
const t = await testRender(<DetailView sp={sp} sig={spanSig(sp)} now={null} width={Number(W)} height={Number(H)} tab={tab as any} full={false} focused imageProtocol={(process.env.PROTO as any) ?? "auto"} scrollRef={sref} />, { width: Number(W), height: Number(H) })
for (let i = 0; i < 25; i++) { await act(async () => { await Bun.sleep(60) }); await t.renderOnce() }
if (process.env.SCROLL) {
  const before = t.captureCharFrame()
  await act(async () => { sref.current?.scrollBy(Number(process.env.SCROLL)) })
  for (let i = 0; i < 5; i++) { await act(async () => { await Bun.sleep(50) }); await t.renderOnce() }
  console.log("scrollTop:", sref.current?.scrollTop, "frame changed:", before !== t.captureCharFrame())
}
const fr = t.captureSpans()
const hex = (c: any) => "#" + [c.r, c.g, c.b].map((x: number) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, "0")).join("")
writeFileSync(out!, JSON.stringify({ cols: fr.cols, rows: fr.rows, lines: fr.lines.map((l) => l.spans.map((s) => ({ t: s.text, w: s.width, fg: hex(s.fg), bg: s.bg.a > 0 ? hex(s.bg) : null, a: s.attributes }))) }))
console.log(sp.kind, sp.name.slice(0, 80))
process.exit(0)
