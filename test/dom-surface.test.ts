/**
 * The DOM surface: every block kind renders, actions reach the host, and a real detail spec from each
 * agent renders without throwing. Runs in happy-dom.
 */
import { GlobalWindow } from "happy-dom"
import { beforeAll, expect, test } from "bun:test"
import type { Action, Block, DetailSpec } from "../src/view/spec"

let render: typeof import("../src/surfaces/dom/render")
beforeAll(async () => {
  const w = new GlobalWindow()
  Object.assign(globalThis, { window: w, document: w.document, HTMLElement: w.HTMLElement, Node: w.Node, navigator: w.navigator })
  render = await import("../src/surfaces/dom/render")
})

const ALL: Block[] = [
  { k: "markdown", text: "**bold** and `code`\n\n- a\n- b" },
  { k: "markdown", text: "thinking", tone: "muted", italic: true },
  { k: "text", text: "plain", tone: "muted", italic: true },
  { k: "code", text: "const x = 1\nconst y = 2", lang: "typescript", lineNumbers: true, firstLine: 10 },
  { k: "code", text: "ls -la", lang: "bash", prompt: "$", wrap: true },
  { k: "code", text: "boom", tone: "bad" },
  { k: "diff", patch: "--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n", path: "x.ts", lineNumbers: true },
  { k: "facts", rows: [{ label: "File", value: "~/x.ts" }, { label: "Exit", value: "1", tone: "bad" }] },
  { k: "image", asset: "s#0", mime: "image/png", bytes: 2048 },
  { k: "todo", items: [{ text: "a", state: "done" }, { text: "b", state: "doing" }, { text: "c", state: "todo" }] },
  { k: "links", items: [{ label: "Bash", detail: "ls", action: { do: "select", span: "t1" } }, { label: "Read", detail: "x", tone: "bad" }] },
  { k: "command", name: "/loop", args: "test it" },
  { k: "heading", text: "Modified", detail: "~/x.ts", tone: "good" },
  { k: "fold", title: "Pasted text, 3 lines", open: false, blocks: [{ k: "markdown", text: "pasted" }] },
  { k: "bars", note: "Summed time", rows: [{ label: "Model", count: 2, value: 3, display: "3.0s", icon: "model" }, { label: "Bash", count: 1, value: 1, display: "1.0s", icon: "shell", failed: 1 }] },
  { k: "more", hidden: 42, unit: "lines", action: { do: "expand" } },
]

test("every block kind renders, and links / more run their actions", () => {
  const acts: Action[] = []
  const images: string[] = []
  const ctx = { act: (a: Action) => acts.push(a), image: (asset: string) => images.push(asset) }
  const kinds = new Set(ALL.map((b) => b.k))
  expect(kinds.size).toBe(13) // every kind in the schema
  const els = ALL.map((b) => render.renderBlock(b, ctx))
  for (const el of els) expect(el.outerHTML.length).toBeGreaterThan(10)
  const links = els[10]!.querySelectorAll("button")
  ;(links[0] as any).click()
  expect((links[1] as any).disabled).toBe(true) // no action: not clickable
  ;(els[15]!.querySelector("button") ?? (els[15] as any)).click()
  expect(acts).toEqual([{ do: "select", span: "t1" }, { do: "expand" }])
  expect(images).toEqual(["s#0"])
  expect(els[15]!.textContent).toBe("42 more lines. Show all.")
  expect(els[11]!.textContent).toBe("/loop test it")
  expect(els[6]!.querySelectorAll(".d-add").length).toBe(1) // built-in diff when no host renderer
})

test("transcript text is inserted as text, never as markup", () => {
  const ctx = { act() {}, image() {} }
  const el = render.renderBlock({ k: "markdown", text: "<img src=x onerror=alert(1)> **<b>x</b>**" }, ctx)
  expect(el.querySelector("img")).toBeNull()
  expect(el.querySelector("b")).toBeNull()
  expect(el.textContent).toContain("<img src=x onerror=alert(1)>")
})

test("real detail specs from every agent render", async () => {
  const { ADAPTERS } = await import("../src/adapters")
  const { buildDetail } = await import("../src/view/detail")
  const ctx = { act() {}, image() {} }
  let n = 0
  for (const a of ADAPTERS) {
    const r = a.discover()[0]
    if (!r) continue
    const h = a.open(r)
    h.poll()
    for (const sp of [...h.root.walk()].slice(0, 120)) {
      const { spec } = buildDetail(sp) as { spec: DetailSpec }
      render.renderDetailHead(spec)
      for (const el of render.renderDetailBody(spec, ctx)) expect(el.tagName).toMatch(/SECTION|DETAILS/)
      n++
    }
  }
  expect(n).toBeGreaterThan(100)
})

test("markdown list items keep their wrapped continuation lines", () => {
  const el = render.markdown("- If the variable is set, use it. Orca exports this\n  for managed sessions.\n- Otherwise, use orca.")
  const items = el.querySelectorAll("li")
  expect(items.length).toBe(2)
  expect(items[0]!.textContent).toBe("If the variable is set, use it. Orca exports this for managed sessions.")
  expect(el.querySelectorAll("p").length).toBe(0)
})
