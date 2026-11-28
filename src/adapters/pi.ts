/**
 * Pi coding agent: ~/.pi/agent/sessions/--<cwd>--/<iso>_<id>.jsonl (append-only, v3 tree format).
 * Entries form a tree via parentId; the active branch is the path from the last entry to the root.
 * LLM call: message.timestamp (ms, stream start) → entry timestamp (end). Tool start = the calling
 * assistant entry; end = toolResult timestamp, or start + durationMs when recorded. Parallel tool
 * results share one batch-end timestamp.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { TraceBuilder } from "../core/builder"
import { contentText, extractImages, oneLine, parseTs } from "../core/format"
import { RebuildSession } from "../core/rebuild"
import { peekFile, safeJson, type Adapter, type SessionRef } from "../core/session"

function sessionsDir() {
  const base = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")
  return join(base, "sessions")
}

function build(path: string, ref: SessionRef) {
  const entries: any[] = []
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const d = line ? safeJson(line) : undefined
    if (d && typeof d === "object") entries.push(d)
  }
  const header = entries.find((e) => e.type === "session") ?? {}
  const byId = new Map<string, any>()
  for (const e of entries) if (e.id && e.type !== "session") byId.set(e.id, e)
  // active branch: walk parents from the last tree entry
  const leaf = [...entries].reverse().find((e) => e.type !== "session" && e.id)
  const active = new Set<string>()
  for (let e = leaf; e; e = e.parentId ? byId.get(e.parentId) : undefined) {
    if (active.has(e.id)) break
    active.add(e.id)
  }
  const abandoned = [...byId.keys()].filter((k) => !active.has(k)).length

  const b = new TraceBuilder(`session:${ref.id}`, ref.title)
  let title: string | null = null
  let firstPrompt = ""
  let model: string | undefined
  for (const e of entries) {
    if (e.type === "session" || (e.id && !active.has(e.id))) continue
    const ts = parseTs(e.timestamp)
    if (e.type === "session_info" && e.name) title = e.name
    else if (e.type === "model_change") model = `${e.provider}/${e.modelId}`
    else if (e.type === "compaction") b.note(ts, "compaction", e.summary ?? "context compacted", { id: e.id })
    else if (e.type === "branch_summary") b.note(ts, "branch summary", e.summary ?? "", { id: e.id })
    else if (e.type === "message") {
      const m = e.message ?? {}
      if (m.role === "user") {
        const text = contentText(m.content)
        firstPrompt ||= text
        b.prompt(ts, text, { id: e.id, images: extractImages(m.content) })
      } else if (m.role === "assistant") {
        const u = m.usage
        const out = u?.output ?? 0
        const sp = b.llm(e.id, ts, {
          start: parseTs(m.timestamp),
          model: m.model ? (m.provider ? `${m.provider}/${m.model}` : m.model) : undefined,
          usage: u ? { input: u.input ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, output: out, reasoning: u.reasoning ?? 0 } : undefined,
          stopReason: m.stopReason,
          error: m.stopReason === "error" || m.stopReason === "aborted" ? (m.errorMessage ?? m.stopReason) : undefined,
          attrs: u?.cost?.total != null ? { cost: `$${u.cost.total.toFixed(4)}` } : undefined,
        })
        for (const blk of Array.isArray(m.content) ? m.content : []) {
          if (blk?.type === "thinking") b.llm(e.id, ts, { thinking: blk.thinking || (blk.thinkingSignature ? "[encrypted reasoning]" : "") })
          else if (blk?.type === "text") b.llm(e.id, ts, { text: blk.text })
          else if (blk?.type === "toolCall") b.toolCall(blk.id, ts, blk.name, blk.arguments, { llmId: e.id })
        }
        if (m.stopReason === "aborted") b.interrupt(ts)
        void sp
      } else if (m.role === "toolResult") {
        b.toolResult(m.toolCallId, parseTs(m.timestamp) ?? ts, {
          output: contentText(m.content), error: !!m.isError, durationMs: m.durationMs ?? m.details?.durationMs,
          images: extractImages(m.content),
          meta: m.details && typeof m.details === "object"
            ? Object.fromEntries(Object.entries(m.details).filter(([, v]) => typeof v !== "object")) : undefined,
        })
        if (typeof m.details?.diff === "string") { const t = b.tools.get(m.toolCallId); if (t) t.attrs.unifiedDiff = m.details.diff }
      } else if (m.role === "bashExecution") {
        b.note(ts, "user !cmd", `${m.command ?? ""}\n${contentText(m.output ?? m.content)}`, { id: e.id })
      } else b.touch(ts)
    } else b.touch(ts)
  }
  const notes = ["tool start times are inferred (the calling LLM call's end); parallel tools share one end time unless durationMs is recorded"]
  if (abandoned) notes.push(`${abandoned} entries on abandoned branches are hidden (showing the active branch)`)
  return {
    root: b.root,
    meta: { title: title ?? (firstPrompt ? oneLine(firstPrompt, 100) : ref.title), cwd: header.cwd, model, version: `pi v${header.version ?? "?"} format`, notes },
  }
}

export const pi: Adapter = {
  id: "pi",
  label: "Pi",
  color: "#f472b6",
  discover() {
    const root = sessionsDir()
    const out: SessionRef[] = []
    if (!existsSync(root)) return out
    for (const dir of readdirSync(root)) {
      const d = join(root, dir)
      let files: string[] = []
      try {
        files = readdirSync(d).filter((f) => f.endsWith(".jsonl"))
      } catch {
        continue
      }
      for (const f of files) {
        const p = join(d, f)
        const st = statSync(p)
        let cwd = "", title = "", id = f.replace(/\.jsonl$/, "").split("_").pop()!
        try {
          const { head, tail } = peekFile(p, 64 * 1024)
          for (const line of (head + "\n" + tail).split("\n")) {
            const e = line.startsWith("{") ? safeJson(line) : undefined
            if (!e) continue
            if (e.type === "session") {
              cwd = e.cwd ?? cwd
              id = e.id ?? id
            } else if (e.type === "session_info" && e.name) title = e.name
            else if (!title && e.type === "message" && e.message?.role === "user") title = oneLine(contentText(e.message.content), 120)
          }
        } catch {}
        out.push({ agent: "pi", id, title: title || "(untitled)", cwd, updated: st.mtimeMs / 1000, size: st.size, loc: p })
      }
    }
    return out
  },
  open(ref) {
    return new RebuildSession(ref, () => [ref.loc], () => build(ref.loc, ref))
  },
}
