/**
 * Colors for the terminal app, derived from the terminal itself: text in its own foreground, greys and
 * tints mixed from its real foreground and background, accents from its ANSI palette (checked for
 * contrast). So it reads on white, grey or black backgrounds and matches the terminal's theme. When the
 * terminal doesn't answer the color query, a neutral palette for light or dark is used.
 */

export interface TerminalColorsLike {
  palette?: (string | null)[]
  defaultForeground?: string | null
  defaultBackground?: string | null
}

type RGB = [number, number, number]

const hex = (c: string): RGB | null => {
  const m = c?.trim().match(/^#?([0-9a-f]{6})([0-9a-f]{2})?$/i)
  if (!m) return null
  const n = parseInt(m[1]!, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
const toHex = ([r, g, b]: RGB) => "#" + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("")
/** a → b by t (0..1), in sRGB */
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
const lum = ([r, g, b]: RGB) => {
  const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}
const contrast = (a: RGB, b: RGB) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number]
  return (x + 0.05) / (y + 0.05)
}

// neutral fallbacks (used when the terminal doesn't report its colors)
const FALLBACK = {
  dark: { fg: "#d4d4d8", bg: "#09090b", ansi: { red: "#f87171", green: "#4ade80", yellow: "#fbbf24", blue: "#60a5fa", magenta: "#c084fc", cyan: "#2dd4bf" } },
  light: { fg: "#27272a", bg: "#ffffff", ansi: { red: "#dc2626", green: "#16a34a", yellow: "#b45309", blue: "#2563eb", magenta: "#9333ea", cyan: "#0d9488" } },
}
const ANSI_INDEX = { red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, cyan: 6 } as const
type Accent = keyof typeof ANSI_INDEX

/** Theme colors (mutable: filled in by applyPalette). `bg` is "transparent" with --transparent. */
export const T = {
  bg: "transparent", panel: "transparent",
  text: "", bright: "", muted: "", faint: "", ghost: "",
  border: "", borderFocus: "", errorBorder: "",
  sel: "", selLane: "", hover: "", lane: "", laneTick: "", pill: "", card: "", code: "",
  accent: "", error: "", errorBg: "", warn: "", warnBg: "", warnText: "", ok: "", live: "", liveBg: "",
  addedBg: "", removedBg: "",
  llm: "", server: "", tool: "", agent: "", hook: "", event: "", turn: "",
  /** whether the background is dark */
  dark: true,
}

/** Observation types, Langfuse-style: badge text and colors (filled in by applyPalette). */
export const TYPE: Record<string, { label: string; fg: string; bg: string }> = {
  session: { label: "TRACE", fg: "", bg: "" },
  turn: { label: "SPAN", fg: "", bg: "" },
  llm: { label: "GENERATION", fg: "", bg: "" },
  server: { label: "TOOL", fg: "", bg: "" },
  tool: { label: "TOOL", fg: "", bg: "" },
  agent: { label: "AGENT", fg: "", bg: "" },
  hook: { label: "SPAN", fg: "", bg: "" },
  event: { label: "EVENT", fg: "", bg: "" },
}

/** Short badge text for dense tree rows (fixed width). */
export const SHORT: Record<string, string> = {
  session: "TRACE", turn: "SPAN", llm: "GEN", server: "TOOL", tool: "TOOL", agent: "AGENT", hook: "HOOK", event: "EVENT",
}

/** Syntax roles (code, diffs, markdown), from the same palette. */
export const SYN = {
  default: "", keyword: "", string: "", number: "", comment: "", func: "", type: "", variable: "", param: "",
  operator: "", tag: "", attr: "", heading: "", link: "", added: "", removed: "", escape: "",
}

let epoch = 0
const listeners = new Set<() => void>()
/** Changes whenever the palette changes (memo keys, caches). */
export const themeEpoch = () => epoch
export function onThemeChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Default: atrace's own dark background and palette. --transparent switches to the terminal's. */
let solid = true
export const isSolidBackground = () => solid
/** Leave the terminal's background and derive colors from the terminal (--transparent). */
export function useTransparentBackground() {
  solid = false
  applyPalette(null)
}

/**
 * Derive every color from what the terminal reports. `mode` is the terminal's light/dark answer, used
 * when it reports no background color.
 */
export function applyPalette(colors: TerminalColorsLike | null, mode?: "dark" | "light" | null) {
  const envDark = (() => {
    const p = process.env.COLORFGBG?.split(";").pop()
    return p == null || p === "" ? null : Number(p) < 7 || Number(p) === 8
  })()
  const reportedBg = !solid && colors?.defaultBackground ? hex(colors.defaultBackground) : null
  const dark = reportedBg ? lum(reportedBg) < 0.4 : mode ? mode === "dark" : envDark ?? true
  const base = solid ? FALLBACK.dark : dark ? FALLBACK.dark : FALLBACK.light
  const bg = reportedBg ?? hex(base.bg)!
  const fgReported = !solid && colors?.defaultForeground ? hex(colors.defaultForeground) : null
  const fg = fgReported && contrast(fgReported, bg) >= 3 ? fgReported : hex(base.fg)!

  // an accent from the terminal's palette: the normal color, else its bright twin, else nudged toward the text
  const accent = (name: Accent): RGB => {
    const pal = solid ? [] : colors?.palette ?? []
    for (const c of [pal[ANSI_INDEX[name]], pal[ANSI_INDEX[name] + 8]].map((x) => (x ? hex(x) : null))) if (c && contrast(c, bg) >= 3) return c
    const c = pal[ANSI_INDEX[name]] ? hex(pal[ANSI_INDEX[name]]!) : null
    const fb = hex(base.ansi[name])!
    if (!c) return fb
    let m = c
    for (let t = 0.15; t <= 0.9 && contrast(m, bg) < 3; t += 0.15) m = mix(c, fg, t)
    return m
  }
  const A = { red: accent("red"), green: accent("green"), yellow: accent("yellow"), blue: accent("blue"), magenta: accent("magenta"), cyan: accent("cyan") }
  // text fading into the background, but never past a minimum contrast (low-contrast themes fade less)
  const toward = (t: number, minContrast = 1) => {
    let k = t
    while (k > 0 && contrast(mix(fg, bg, k), bg) < minContrast) k -= 0.02
    return toHex(mix(fg, bg, Math.max(0, k)))
  }
  const tint = (c: RGB, t: number) => toHex(mix(bg, c, t)) // the background washed with a color

  Object.assign(T, {
    bg: solid ? toHex(bg) : "transparent", panel: solid ? toHex(mix(bg, fg, 0.02)) : "transparent",
    text: toHex(fg), bright: toHex(mix(fg, dark ? [255, 255, 255] : [0, 0, 0], 0.35)),
    muted: toward(0.3, 3), faint: toward(0.52, 1.9), ghost: toward(0.68, 1.5),
    border: toward(0.8, 1.25), borderFocus: toward(0.55, 1.8), errorBorder: tint(A.red, 0.5),
    sel: tint(fg, dark ? 0.12 : 0.09), selLane: tint(fg, 0.08), hover: tint(fg, 0.06), lane: tint(fg, dark ? 0.06 : 0.05),
    laneTick: tint(fg, 0.1), pill: tint(fg, dark ? 0.09 : 0.07), card: tint(fg, 0.04), code: tint(fg, dark ? 0.05 : 0.035),
    accent: toHex(A.blue), error: toHex(A.red), errorBg: tint(A.red, 0.18), warn: toHex(A.yellow), warnBg: tint(A.yellow, 0.18),
    warnText: toHex(mix(A.yellow, fg, 0.35)), ok: toHex(A.green), live: toHex(A.green), liveBg: tint(A.green, 0.16),
    addedBg: tint(A.green, dark ? 0.16 : 0.13), removedBg: tint(A.red, dark ? 0.16 : 0.13),
    llm: toHex(A.magenta), server: toHex(A.magenta), tool: toHex(A.yellow), agent: toHex(mix(A.red, A.magenta, 0.5)),
    hook: toHex(A.cyan), event: toHex(A.green), turn: toHex(A.blue), dark,
  })
  const kind: Record<string, RGB> = { session: mix(fg, bg, 0.15), turn: A.blue, llm: A.magenta, server: A.magenta, tool: A.yellow, agent: mix(A.red, A.magenta, 0.5), hook: A.cyan, event: A.green }
  for (const [k, c] of Object.entries(kind)) Object.assign(TYPE[k]!, { fg: toHex(c), bg: tint(c, dark ? 0.2 : 0.16) })
  Object.assign(SYN, {
    default: toHex(fg), keyword: toHex(A.magenta), string: toHex(A.green), number: toHex(A.yellow), comment: toward(0.45, 2.5),
    func: toHex(A.blue), type: toHex(A.cyan), variable: toHex(fg), param: toHex(mix(A.yellow, fg, 0.4)), operator: toward(0.3, 3),
    tag: toHex(A.red), attr: toHex(A.yellow), heading: toHex(mix(fg, dark ? [255, 255, 255] : [0, 0, 0], 0.35)), link: toHex(A.blue),
    added: toHex(A.green), removed: toHex(A.red), escape: toHex(A.red),
  })
  epoch++
  for (const fn of listeners) fn()
}

applyPalette(null) // the default dark palette; usable before the terminal answers (tests, snapshots)

export const KIND_ICON: Record<string, string> = { turn: "◆", llm: "●", server: "◇", tool: "▸", agent: "◎", hook: "⚑", event: "·", session: "■" }
