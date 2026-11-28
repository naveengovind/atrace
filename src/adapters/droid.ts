/**
 * Factory Droid: ~/.factory/sessions/<cwd-slug>/<uuid>.jsonl (+ <uuid>.settings.json with the model).
 * Line 0 = session_start {title, sessionTitle, cwd}; then message records {id, timestamp, message{role,
 * content, visibility}}. "context-…"/llm_only user records are injected context; user_only ones are UI
 * notices (how failed LLM calls show up). LLM span = previous record → assistant record (inferred);
 * tool = tool_use → tool_result. No per-call tokens on disk (only session totals in settings.json).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { TraceBuilder } from "../core/builder"
import { contentText, oneLine, parseTs } from "../core/format"
import { RebuildSession } from "../core/rebuild"
import { peekFile, safeJson, type Adapter, type SessionRef } from "../core/session"

const ROOT = join(homedir(), ".factory", "sessions")

function build(ref: SessionRef) {
  const path: string = ref.loc.path
  const b = new TraceBuilder(`session:${ref.id}`, ref.title)
  let head: any = {}
  let lastTs: number | null = null
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const d = line ? safeJson(line) : null
    if (!d) continue
    const ts = parseTs(d.timestamp)
    if (d.type === "session_start") head = d
    else if (d.type === "compaction_state") b.note(ts, "compaction", `${d.summaryKind ?? "compaction"} (${d.removedCount ?? "?"} messages removed)`)
    else if (d.type === "todo_state") b.touch(ts)
    else if (d.type === "message") {
      const m = d.message ?? {}
      const content = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }]
      if (m.role === "user") {
        const results = content.filter((c: any) => c?.type === "tool_result")
        if (results.length) {
          for (const r of results) b.toolResult(r.tool_use_id, ts, { output: contentText(r.content), error: !!r.is_error })
        } else if (String(d.id ?? "").startsWith("context-") || m.visibility === "llm_only") {
          b.touch(ts)
        } else if (m.visibility === "user_only") {
          b.note(ts, "notice", contentText(content), { error: /error|no active subscription/i.test(contentText(content)) })
        } else {
          const texts = content.filter((c: any) => c?.type === "text").map((c: any) => c.text as string)
          // legacy files put system reminders and the prompt in one record; the prompt is the last text block
          const prompt = texts.filter((t: string) => !t.trimStart().startsWith("<system-reminder>")).pop() ?? texts.pop() ?? ""
          b.prompt(ts, prompt, { id: d.id })
        }
      } else if (m.role === "assistant") {
        const sp = b.llm(d.id, ts, { start: lastTs ?? undefined, model: ref.loc.model })
        sp.attrs.timing = "inferred"
        for (const c of content) {
          if (c?.type === "text") b.llm(d.id, ts, { text: c.text })
          else if (c?.type === "thinking") b.llm(d.id, ts, { thinking: c.thinking || "[encrypted]" })
          else if (c?.type === "tool_use") b.toolCall(c.id, ts, c.name, c.input, { llmId: d.id })
        }
      }
    }
    if (ts != null) lastTs = ts
  }
  return {
    root: b.root,
    meta: {
      title: head.sessionTitle || head.title || ref.title, cwd: head.cwd ?? ref.cwd, model: ref.loc.model, version: "Factory Droid",
      notes: ["LLM start times are inferred from the previous record; Droid stores no per-call token usage"],
    },
  }
}

export const droid: Adapter = {
  id: "droid",
  label: "Droid",
  color: "#fb923c",
  discover() {
    const out: SessionRef[] = []
    if (!existsSync(ROOT)) return out
    const files: string[] = []
    for (const e of readdirSync(ROOT, { withFileTypes: true })) {
      if (e.isDirectory()) for (const f of readdirSync(join(ROOT, e.name))) { if (f.endsWith(".jsonl")) files.push(join(ROOT, e.name, f)) }
      else if (e.name.endsWith(".jsonl")) files.push(join(ROOT, e.name))
    }
    for (const p of files) {
      const st = statSync(p)
      let title = "", cwd = "", model: string | undefined
      try {
        const { head } = peekFile(p, 16 * 1024)
        const first = safeJson(head.split("\n")[0] ?? "")
        title = first?.sessionTitle || first?.title || ""
        cwd = first?.cwd ?? ""
        // a 1-line file is a stub with no conversation
        if (!head.includes('"type":"message"')) continue
      } catch {
        continue
      }
      try {
        model = JSON.parse(readFileSync(p.replace(/\.jsonl$/, ".settings.json"), "utf8")).model
      } catch {}
      const id = p.split("/").pop()!.replace(/\.jsonl$/, "")
      out.push({ agent: "droid", id, title: oneLine(title || "(untitled)", 120), cwd, updated: st.mtimeMs / 1000, size: st.size, loc: { path: p, model } })
    }
    return out
  },
  open(ref) {
    return new RebuildSession(ref, () => [ref.loc.path], () => build(ref))
  },
}
