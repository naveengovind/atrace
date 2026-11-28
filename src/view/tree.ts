/**
 * The tree every surface shows: which spans are rows, and what sits under each. One definition, so the
 * terminal app, the text output and any later surface agree on carets, counts and where a step lives.
 */
import type { Span } from "../core/span"

/** Hooks under this many seconds that didn't fail are noise; surfaces hide them unless asked. */
export const QUICK_HOOK_S = 0.25

export interface TreeOpts {
  /** show quick hooks too */
  hooks: boolean
}

export const isQuickHook = (sp: Span) => sp.kind === "hook" && !sp.error && (sp.duration ?? 0) < QUICK_HOOK_S

function visible(list: Span[], o: TreeOpts): Span[] {
  return o.hooks ? list : list.filter((c) => !isQuickHook(c))
}

/** A tool whose only child is the subagent it started: that subagent's steps show right under the tool. */
export function soleAgent(sp: Span, o: TreeOpts): Span | null {
  if (sp.kind !== "tool") return null
  const list = visible(sp.children, o)
  return list.length === 1 && list[0]!.kind === "agent" ? list[0]! : null
}

/** The rows shown under a span. */
export function kidsOf(sp: Span, o: TreeOpts): Span[] {
  return visible((soleAgent(sp, o) ?? sp).children, o)
}

/** The row that stands for a span: a subagent folded into its tool is shown by the tool's row. */
export function shownAs(sp: Span, o: TreeOpts): Span {
  return sp.kind === "agent" && sp.parent && soleAgent(sp.parent, o) === sp ? sp.parent : sp
}

/** Rows from the root down to the row showing `sp` (exclusive), skipping folded subagents. */
export function pathTo(sp: Span, o: TreeOpts): Span[] {
  const chain: Span[] = []
  for (let a = shownAs(sp, o).parent; a; a = a.parent) if (shownAs(a, o) === a) chain.unshift(a)
  return chain
}

/** Depth-first rows under `root` (root included) for the expanded set. */
export function flatten(root: Span, expanded: Set<string>, o: TreeOpts): { sp: Span; depth: number }[] {
  const rows: { sp: Span; depth: number }[] = []
  const rec = (sp: Span, depth: number) => {
    rows.push({ sp, depth })
    if (expanded.has(sp.id)) for (const c of kidsOf(sp, o)) rec(c, depth + 1)
  }
  rec(root, 0)
  return rows
}
