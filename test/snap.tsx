/**
 * Headless visual check: render the real app with the OpenTUI test renderer, drive keys,
 * and save each frame as text + SVG (convert to PNG with `magick`).
 *   bun test/snap.tsx <outdir> <session-id|-> <keys...>
 * keys: names like down,up,return,tab,escape or literal chars; "wait:ms" pauses.
 */
import { testRender } from "@opentui/react/test-utils"
import { act } from "react"
import { writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { App } from "../src/ui/app"
import { discoverAll } from "../src/adapters"
import { applyPalette, useTransparentBackground } from "../src/ui/theme"
import { readFileSync } from "node:fs"

// PALETTE=file.json: render with a terminal's reported colors ({ colors: { defaultForeground, defaultBackground, palette } })
if (process.env.PALETTE) useTransparentBackground(), applyPalette(JSON.parse(readFileSync(process.env.PALETTE, "utf8")).colors)

const origErr = console.error
console.error = (...a: any[]) => { if (!String(a[0]).includes("not wrapped in act")) origErr(...a) }
const [outDir, sid, ...keys] = Bun.argv.slice(2)
mkdirSync(outDir!, { recursive: true })
const W = Number(process.env.W ?? 180), H = Number(process.env.H ?? 48)

let initial
if (sid && sid !== "-") {
  const { sessions } = discoverAll()
  initial = sessions.find((s) => s.id.startsWith(sid))
  if (!initial) throw new Error("no session " + sid)
}

const t = await testRender(<App initial={initial} follow={false} />, { width: W, height: H, kittyKeyboard: !!process.env.KITTY })
const settle = async (ms = 300) => {
  for (let i = 0; i < Math.ceil(ms / 50); i++) {
    await act(async () => {
      await Bun.sleep(50)
    })
    await t.renderOnce()
  }
}

function hex(c: any) {
  const f = (x: number) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, "0")
  return `#${f(c.r)}${f(c.g)}${f(c.b)}`
}
function svg(): string {
  const fr = t.captureSpans()
  const cw = 8.4, ch = 17
  const out: string[] = [`<?xml version="1.0" encoding="UTF-8"?>`, `<svg xmlns="http://www.w3.org/2000/svg" width="${fr.cols * cw}" height="${fr.rows * ch}" font-family="JetBrains Mono" font-size="14">`]
  out.push(`<rect width="100%" height="100%" fill="#0f111a"/>`)
  fr.lines.forEach((ln, y) => {
    let x = 0
    for (const s of ln.spans) {
      const w = s.width
      if (s.bg.a > 0) out.push(`<rect x="${x * cw}" y="${y * ch}" width="${w * cw + 0.5}" height="${ch + 0.5}" fill="${hex(s.bg)}"/>`)
      const txt = s.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/ /g, "&#160;")
      if (s.text.trim()) {
        const bold = s.attributes & 1 ? ' font-weight="bold"' : ""
        const ital = s.attributes & 4 ? ' font-style="italic"' : ""
        out.push(`<text x="${x * cw}" y="${y * ch + 13}" fill="${hex(s.fg)}"${bold}${ital} xml:space="preserve" textLength="${w * cw}" lengthAdjust="spacingAndGlyphs">${txt}</text>`)
      }
      x += w
    }
  })
  out.push("</svg>")
  return out.join("\n")
}

let n = 0
const snap = (name: string) => {
  writeFileSync(join(outDir!, `${String(n).padStart(2, "0")}-${name}.txt`), t.captureCharFrame())
  const fr = t.captureSpans()
  writeFileSync(join(outDir!, `${String(n).padStart(2, "0")}-${name}.json`), JSON.stringify({
    cols: fr.cols, rows: fr.rows,
    lines: fr.lines.map((l) => l.spans.map((s) => ({ t: s.text, w: s.width, fg: hex(s.fg), bg: s.bg.a > 0 ? hex(s.bg) : null, a: s.attributes }))),
  }))
  n++
}

await settle(1200)
snap("start")
for (const k of keys) {
  if (k.startsWith("wait:")) {
    await settle(Number(k.slice(5)))
    continue
  }
  if (k.startsWith("snap:")) {
    snap(k.slice(5))
    continue
  }
  await act(async () => {
    const NAMED: Record<string, string> = {
      return: "RETURN", escape: "ESCAPE", tab: "TAB", backspace: "BACKSPACE", home: "HOME", end: "END",
      up: "ARROW_UP", down: "ARROW_DOWN", left: "ARROW_LEFT", right: "ARROW_RIGHT",
    }
    if (k.length === 1) t.mockInput.pressKey(k, k !== k.toLowerCase() ? { shift: true } : undefined)
    else if (NAMED[k]) t.mockInput.pressKey(NAMED[k] as any)
    else throw new Error("unknown key " + k)
  })
  await settle(150)
}
snap("end")
await t.dispose?.()
process.exit(0)
