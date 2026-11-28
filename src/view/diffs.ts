/** Unified diffs from the shapes agents record (old/new strings, Claude hunks, apply_patch, Pi diffs). Pure. */
import type { Span } from "../core/span"


/** Minimal line diff (LCS) → unified diff text with one hunk. */
export function unifiedFromStrings(oldS: string, newS: string, path = "file"): string {
  const a = oldS.split("\n"), b = newS.split("\n")
  const lines: string[] = []
  if (a.length * b.length > 250_000) {
    for (const l of a) lines.push("-" + l)
    for (const l of b) lines.push("+" + l)
  } else {
    const n = a.length, m = b.length
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    let i = 0, j = 0
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) (lines.push(" " + a[i]), i++, j++)
      // removals before additions, as git prints them
      else if (i < n && (j >= m || dp[i + 1]![j]! >= dp[i]![j + 1]!)) (lines.push("-" + a[i]), i++)
      else (lines.push("+" + b[j]), j++)
    }
  }
  const oldN = lines.filter((l) => l[0] !== "+").length
  const newN = lines.filter((l) => l[0] !== "-").length
  return `--- a/${path}\n+++ b/${path}\n@@ -1,${oldN} +1,${newN} @@\n${lines.join("\n")}\n`
}

/** Claude structuredPatch hunks → unified diff with real line numbers. */
export function unifiedFromHunks(hunks: any[], path = "file"): string {
  let out = `--- a/${path}\n+++ b/${path}\n`
  for (const h of hunks) {
    out += `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n`
    for (const l of h.lines ?? []) out += l + "\n"
  }
  return out
}

/** Codex/OpenAI apply_patch envelope → one unified diff per file, with computed hunk counts. */
export function unifiedFromApplyPatch(patch: string): { path: string; diff: string; kind: string }[] {
  const files: { path: string; diff: string; kind: string }[] = []
  const sections = patch.split(/^\*\*\* (?=(?:Update|Add|Delete) File: )/m).slice(1)
  for (const sec of sections) {
    const head = sec.match(/^(Update|Add|Delete) File: (.+)$/m)
    if (!head) continue
    const kind = head[1]!, path = head[2]!.trim()
    const body = sec.split("\n").slice(1).filter((l) => !l.startsWith("*** End Patch") && !l.startsWith("*** Move to:"))
    const hunks: string[][] = []
    let cur: string[] | null = null
    for (const l of body) {
      if (l.startsWith("@@")) {
        cur = []
        hunks.push(cur)
      } else if (/^[ +-]/.test(l) || l === "") {
        if (!cur) hunks.push((cur = []))
        cur.push(l === "" ? " " : l)
      }
    }
    let diff = `--- a/${path}\n+++ b/${path}\n`
    let line = 1
    for (const h of hunks) {
      while (h.length && h[h.length - 1] === " ") h.pop()
      if (!h.length) continue
      const oldN = h.filter((l) => l[0] !== "+").length, newN = h.filter((l) => l[0] !== "-").length
      diff += `@@ -${kind === "Add" ? 0 : line},${oldN} +${kind === "Delete" ? 0 : line},${newN} @@\n${h.join("\n")}\n`
      line += Math.max(oldN, newN) + 1
    }
    files.push({ path, diff, kind })
  }
  return files
}

/** True when every hunk header's line counts match its body (raw tool output is often truncated or mixed). */
export function validDiff(d: string): boolean {
  const lines = d.split("\n")
  let i = lines.findIndex((l) => l.startsWith("@@"))
  if (i < 0) return false
  while (i < lines.length) {
    const m = lines[i]!.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/)
    if (!m) {
      if (/^(diff --git|---|\+\+\+|index |new file|deleted file|similarity|rename)/.test(lines[i]!) || lines[i] === "") { i++; continue }
      return false
    }
    const want = [Number(m[1] ?? 1), Number(m[2] ?? 1)]
    let o = 0, n = 0
    i++
    while (i < lines.length && (o < want[0]! || n < want[1]!)) {
      const c = lines[i]![0]
      if (c === "-") o++
      else if (c === "+") n++
      else if (c === " " || lines[i] === "") (o++, n++)
      else if (c === "\\") {}
      else return false
      i++
    }
    if (o !== want[0] || n !== want[1]) return false
  }
  return true
}

/** Pi's diff format ("   3 ctx", "+  4 added", "-  4 removed", "  ..." gaps; old-file numbers) → unified diff. */
export function unifiedFromPiDiff(d: string, path = "file"): string | null {
  if (/^(---|@@)/m.test(d)) return d // already unified
  const hunks: { lines: string[]; oldStart: number }[] = []
  let cur: { lines: string[]; oldStart: number } | null = null
  for (const raw of d.split("\n")) {
    const m = raw.match(/^([ +-])\s*(\d+) (.*)$/) ?? raw.match(/^([ +-])\s*(\d+)$/)
    if (!m) {
      if (/^\s*\.\.\.\s*$/.test(raw)) cur = null
      continue
    }
    if (!cur) hunks.push((cur = { lines: [], oldStart: Number(m[2]) }))
    cur.lines.push(m[1] + (m[3] ?? ""))
  }
  if (!hunks.length) return null
  let out = `--- a/${path}\n+++ b/${path}\n`
  let delta = 0
  for (const h of hunks) {
    const oldN = h.lines.filter((l) => l[0] !== "+").length, newN = h.lines.filter((l) => l[0] !== "-").length
    out += `@@ -${h.oldStart},${oldN} +${h.oldStart + delta},${newN} @@\n${h.lines.join("\n")}\n`
    delta += newN - oldN
  }
  return out
}


/** Lines added and removed by a tool call, when its input or result records a change. */
export function diffSize(sp: Span): { add: number; del: number } | undefined {
  let d: string | null = null
  const inp = sp.attrs.input
  try {
    if (sp.attrs.patch?.length) d = unifiedFromHunks(sp.attrs.patch)
    else if (typeof sp.attrs.unifiedDiff === "string") d = unifiedFromPiDiff(sp.attrs.unifiedDiff, "")
    else if (inp && typeof inp === "object") {
      const o = inp.old_string ?? inp.oldString ?? inp.old_str ?? inp.oldText
      const n = inp.new_string ?? inp.newString ?? inp.new_str ?? inp.newText
      if (typeof n === "string" && typeof (o ?? "") === "string" && ("old_string" in inp || "oldString" in inp || "old_str" in inp || "oldText" in inp)) d = unifiedFromStrings(o ?? "", n)
      else if (typeof inp.input === "string" && inp.input.includes("*** Begin Patch")) d = unifiedFromApplyPatch(inp.input).map((f) => f.diff).join("\n")
    } else if (typeof inp === "string" && inp.includes("*** Begin Patch")) d = unifiedFromApplyPatch(inp).map((f) => f.diff).join("\n")
  } catch {}
  if (!d) return undefined
  let add = 0, del = 0
  for (const l of d.split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue
    if (l[0] === "+") add++
    else if (l[0] === "-") del++
  }
  return add || del ? { add, del } : undefined
}
