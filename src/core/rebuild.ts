import { mtimeOf, type SessionHandle, type SessionMeta, type SessionRef } from "./session"
import { Span } from "./span"

/**
 * For formats that rewrite files in place (or are tiny), the simplest correct live behavior is
 * a full re-parse whenever a watched file changes. Span ids stay stable across rebuilds, so the
 * UI keeps expansion and selection.
 */
export class RebuildSession implements SessionHandle {
  root: Span
  private m: SessionMeta
  private stamps = ""

  constructor(
    readonly ref: SessionRef,
    private files: () => string[],
    private build: () => { root: Span; meta: SessionMeta },
  ) {
    this.root = new Span(`session:${ref.id}`, "session", ref.title, null)
    this.m = { title: ref.title, cwd: ref.cwd }
  }

  meta() {
    return this.m
  }

  lastWrite() {
    return Math.max(0, ...this.files().map(mtimeOf))
  }

  poll(): boolean {
    const files = this.files()
    const stamps = files.map((f) => `${f}:${mtimeOf(f)}`).join("|")
    if (stamps === this.stamps) return false
    try {
      const r = this.build()
      this.root = r.root
      this.m = r.meta
      this.stamps = stamps
      return true
    } catch {
      return false // caught a file mid-write; retry on the next poll
    }
  }
}
