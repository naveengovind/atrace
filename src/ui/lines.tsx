/** Tiny line-based rendering layer: every visible row is an explicit list of styled segments. */
import { TextAttributes } from "@opentui/core"
import { T } from "./theme"

export interface Seg {
  t: string
  fg?: string
  bg?: string
  b?: boolean
  i?: boolean
  u?: boolean
}
export type Line = Seg[]

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export function width(s: string): number {
  return Bun.stringWidth(s)
}

/** Truncate to display width w (with ellipsis), never splitting graphemes. */
export function trunc(s: string, w: number): string {
  if (w <= 0) return ""
  if (width(s) <= w) return s
  if (/^ *$/.test(s)) return s.slice(0, w)
  let out = ""
  let used = 0
  for (const { segment } of segmenter.segment(s)) {
    const cw = width(segment)
    if (used + cw > w - 1) break
    out += segment
    used += cw
  }
  return out + "…"
}

export function padEnd(s: string, w: number): string {
  const t = trunc(s, w)
  return t + " ".repeat(Math.max(0, w - width(t)))
}

export function padStart(s: string, w: number): string {
  const t = trunc(s, w)
  return " ".repeat(Math.max(0, w - width(t))) + t
}

export function lineWidth(l: Line): number {
  let n = 0
  for (const s of l) n += width(s.t)
  return n
}

/** Fit a line to exactly w columns: truncate the overflow, pad the rest with `fillBg`. */
export function fit(l: Line, w: number, fillBg?: string): Line {
  const out: Line = []
  let used = 0
  for (const s of l) {
    if (used >= w) break
    const sw = width(s.t)
    if (used + sw <= w) {
      out.push(s)
      used += sw
    } else {
      out.push({ ...s, t: trunc(s.t, w - used) })
      used = w
    }
  }
  if (used < w) out.push({ t: " ".repeat(w - used), bg: fillBg })
  return out
}

/** Hard-wrap plain text to width, preserving newlines; expands tabs. */
export function wrap(text: string, w: number, maxLines = Infinity): string[] {
  const out: string[] = []
  if (w < 4) w = 4
  for (const raw of text.replace(/\t/g, "  ").replace(/\r/g, "").split("\n")) {
    if (out.length >= maxLines) break
    if (raw === "") {
      out.push("")
      continue
    }
    let cur = ""
    let used = 0
    for (const { segment } of segmenter.segment(raw)) {
      const cw = width(segment)
      if (used + cw > w) {
        out.push(cur)
        if (out.length >= maxLines) break
        cur = ""
        used = 0
      }
      cur += segment
      used += cw
    }
    if (out.length < maxLines) out.push(cur)
  }
  return out
}

function attrs(s: Seg): number | undefined {
  let a = 0
  if (s.b) a |= TextAttributes.BOLD
  if (s.i) a |= TextAttributes.ITALIC
  if (s.u) a |= TextAttributes.UNDERLINE
  return a || undefined
}

export function LineView({ line, bg }: { line: Line; bg?: string }) {
  return (
    <text wrapMode="none" bg={bg}>
      {line.map((s, i) => (
        <span key={i} fg={s.fg ?? T.text} bg={s.bg ?? bg} attributes={attrs(s)}>
          {s.t}
        </span>
      ))}
    </text>
  )
}

export function Lines({ lines, w, bg }: { lines: Line[]; w: number; bg?: string }) {
  return (
    <>
      {lines.map((l, i) => (
        <LineView key={i} line={fit(l, w, bg)} bg={bg} />
      ))}
    </>
  )
}
