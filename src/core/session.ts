import { closeSync, openSync, readSync, statSync } from "node:fs"
import type { Span } from "./span"

export type AgentId = "claude" | "codex" | "opencode" | "cursor" | "gemini" | "antigravity" | "pi" | "droid" | "goose" | "grok"

/** Cheap listing entry, produced without parsing the whole session. */
export interface SessionRef {
  agent: AgentId
  id: string
  title: string
  cwd: string
  updated: number // epoch seconds
  size: number // bytes (approximate for DB-backed agents)
  /** adapter-private locator: a file path, db path + key, etc. */
  loc: any
}

export interface SessionMeta {
  title: string
  cwd?: string
  branch?: string
  model?: string
  version?: string
  /** caveats the UI should surface (e.g. "no per-event timestamps") */
  notes?: string[]
}

/** A loaded session. poll() picks up new data (appended bytes / new rows); returns true if changed. */
export interface SessionHandle {
  ref: SessionRef
  root: Span
  meta(): SessionMeta
  poll(): boolean
  /** epoch seconds of the newest write we know about (used for LIVE detection) */
  lastWrite(): number
}

export interface Adapter {
  id: AgentId
  label: string
  color: string
  discover(): SessionRef[]
  open(ref: SessionRef): SessionHandle
}

/** Incremental line reader: returns only complete lines appended since the last call. */
export class JsonlTail {
  offset = 0
  private partial: Buffer = Buffer.alloc(0)
  constructor(readonly path: string) {}

  read(): string[] {
    let size: number
    try {
      size = statSync(this.path).size
    } catch {
      return []
    }
    if (size < this.offset) {
      this.offset = 0 // truncated or rewritten
      this.partial = Buffer.alloc(0)
    }
    if (size === this.offset) return []
    const fd = openSync(this.path, "r")
    let chunk: Buffer
    try {
      const len = size - this.offset
      chunk = Buffer.allocUnsafe(len)
      let got = 0
      while (got < len) {
        const n = readSync(fd, chunk, got, len - got, this.offset + got)
        if (n <= 0) break
        got += n
      }
      chunk = chunk.subarray(0, got)
      this.offset += got
    } finally {
      closeSync(fd)
    }
    // split on raw newline bytes so a read ending mid-character never corrupts a line
    const data = this.partial.length ? Buffer.concat([this.partial, chunk]) : chunk
    const lines: string[] = []
    let start = 0
    for (let i = data.indexOf(10); i !== -1; i = data.indexOf(10, start)) {
      lines.push(data.toString("utf8", start, i))
      start = i + 1
    }
    this.partial = Buffer.from(data.subarray(start))
    return lines
  }
}

export function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs / 1000
  } catch {
    return 0
  }
}

export function safeJson(line: string): any {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/** Read the head and tail of a file cheaply (for titles in listings). */
export function peekFile(path: string, bytes = 96 * 1024): { head: string; tail: string; size: number } {
  const size = statSync(path).size
  const fd = openSync(path, "r")
  try {
    const hb = Buffer.allocUnsafe(Math.min(bytes, size))
    readSync(fd, hb, 0, hb.length, 0)
    let tail = ""
    if (size > bytes) {
      const start = Math.max(bytes, size - bytes)
      const tb = Buffer.allocUnsafe(size - start)
      readSync(fd, tb, 0, tb.length, start)
      tail = tb.toString("utf8")
    }
    return { head: hb.toString("utf8"), tail, size }
  } finally {
    closeSync(fd)
  }
}
