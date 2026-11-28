/** Diffs drawn by @pierre/diffs (Shiki highlighting, word-level changes), themed to match Orca. */
import { FileDiff, getSingularPatch } from "@pierre/diffs"

let live: FileDiff[] = []

/** Light or dark, from the panel's actual background (Orca's theme variables drive it). */
export function isLight(): boolean {
  const m = getComputedStyle(document.body).backgroundColor.match(/\d+(\.\d+)?/g)
  if (!m || m.length < 3) return false
  const [r, g, b] = m.slice(0, 3).map(Number) as [number, number, number]
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.5
}

/**
 * Render a unified diff into `host`. Patches without file headers get a synthetic one named `name`
 * (its extension picks the language). Throws if the patch can't be parsed, so callers can fall back.
 */
export function pierreDiff(host: HTMLElement, diff: string, opts: { name?: string; lang?: string; numbers: boolean }) {
  const name = opts.name || "file"
  const patch = /^--- /m.test(diff) ? diff : `--- a/${name}\n+++ b/${name}\n${diff}`
  const fileDiff = getSingularPatch(patch)
  if (!fileDiff?.hunks?.length) throw new Error("empty diff")
  // a name without an extension can't pick a language: use the one the spec carries
  if (opts.lang && !/\.[A-Za-z0-9]+$/.test(fileDiff.name)) (fileDiff as { lang?: string }).lang = opts.lang
  const view = new FileDiff({
    theme: { dark: "pierre-dark", light: "pierre-light" },
    themeType: isLight() ? "light" : "dark",
    diffStyle: "unified",
    overflow: "wrap",
    disableFileHeader: true,
    disableLineNumbers: !opts.numbers,
    // word-level marks help on small edits; on a rewritten block nearly every token lights up
    ...(changedLines(patch) > 40 ? { lineDiffType: "none" as const } : {}),
  })
  view.render({ fileDiff, containerWrapper: host })
  live.push(view)
  return view
}

function changedLines(patch: string): number {
  let n = 0
  for (const l of patch.split("\n")) if ((l[0] === "+" || l[0] === "-") && !l.startsWith("+++") && !l.startsWith("---")) n++
  return n
}

/** Release the diffs of the previous detail before drawing a new one. */
export function releaseDiffs() {
  for (const v of live) {
    try {
      v.cleanUp()
    } catch {}
  }
  live = []
}
