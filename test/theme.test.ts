/** The terminal-derived palette stays readable on any background the terminal reports. */
import { expect, test } from "bun:test"
import { applyPalette, isSolidBackground, SYN, T, TYPE, useTransparentBackground } from "../src/ui/theme"

test("solid dark background by default", () => {
  expect(isSolidBackground()).toBe(true)
  expect(T.bg).toBe("#09090b")
  useTransparentBackground() // the rest: --transparent, colors from the terminal
  expect(T.bg).toBe("transparent")
})

const hex = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) as [number, number, number]
const lum = (c: string) => {
  const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  const [r, g, b] = hex(c)
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number]
  return (x + 0.05) / (y + 0.05)
}
const xterm = ["#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5", "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff"]

const TERMINALS = [
  { name: "white (macOS Terminal)", fg: "#000000", bg: "#ffffff", palette: xterm },
  { name: "near-black", fg: "#d4d4d8", bg: "#09090b", palette: xterm },
  { name: "grey (Claude Code dark)", fg: "#e8e6e3", bg: "#262624", palette: xterm },
  { name: "Solarized Light", fg: "#657b83", bg: "#fdf6e3", palette: ["#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5", "#002b36", "#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1", "#fdf6e3"] },
]

for (const t of TERMINALS) {
  test(`readable on ${t.name}`, () => {
    applyPalette({ defaultForeground: t.fg, defaultBackground: t.bg, palette: t.palette })
    expect(T.dark).toBe(lum(t.bg) < 0.4)
    expect(T.text).toBe(t.fg) // the terminal's own text color
    expect(contrast(T.muted, t.bg)).toBeGreaterThanOrEqual(3)
    expect(contrast(T.faint, t.bg)).toBeGreaterThanOrEqual(1.8) // hints, still visible
    for (const c of [T.accent, T.error, T.warn, T.ok, SYN.keyword, SYN.string, SYN.func, SYN.type, ...Object.values(TYPE).map((k) => k.fg)]) expect(contrast(c, t.bg)).toBeGreaterThanOrEqual(3)
    for (const k of Object.values(TYPE)) expect(contrast(k.fg, k.bg)).toBeGreaterThanOrEqual(2.5) // badge text on its badge
    for (const c of [T.sel, T.code, T.pill, T.addedBg, T.removedBg]) {
      expect(c).not.toBe(t.bg)
      expect(contrast(c, t.bg)).toBeLessThan(1.6) // a tint, not a block
    }
    expect(T.bg).toBe("transparent")
  })
}

test("no colors reported: a neutral palette for the terminal's light/dark mode", () => {
  applyPalette(null, "light")
  expect(T.dark).toBe(false)
  expect(contrast(T.text, "#ffffff")).toBeGreaterThan(7)
  applyPalette(null, "dark")
  expect(T.dark).toBe(true)
  expect(contrast(T.text, "#000000")).toBeGreaterThan(7)
})
