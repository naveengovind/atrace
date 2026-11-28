/** Display formatting shared by builders and surfaces. Browser-safe: no Node imports. */

/** "146ms", "4.2s", "38s", "2m 05s", "1h 07m"; "" when unknown. */
export function dur(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return ""
  if (sec < 0) sec = 0
  if (sec < 1) return `${Math.round(sec * 1000)}ms`
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${String(Math.floor(sec % 60)).padStart(2, "0")}s`
  return `${Math.floor(sec / 3600)}h ${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}m`
}

/** 950, 1.2k, 18k, 3.4M */
export function num(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

export function plural(n: number, one: string, many = one + "s"): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`
}

/** "Nov 27, 7:50:41 PM" in the viewer's time zone. */
export function clock(ts: number | null | undefined): string {
  if (ts == null) return ""
  return new Date(ts * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" })
}

export function oneLine(s: string, n = 80): string {
  const t = s.replace(/\s+/g, " ").trim()
  return t.length > n ? t.slice(0, n - 1) + "…" : t
}

export function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/** Markdown as one plain line: drop code fences, emphasis, code ticks, heading marks and link targets. */
export function plainLine(md: string, n: number): string {
  return oneLine(
    md
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|`/g, "")
      .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, ""),
    n,
  )
}

/** Event labels as people say them. */
export function eventLabel(raw: string): string {
  if (/^(human|user)$/.test(raw)) return "You"
  if (raw === "interrupt") return "Interrupted"
  if (raw === "injected") return "Injected"
  if (raw === "compaction" || raw === "compact_boundary") return "Context compacted"
  return capitalize(raw)
}
