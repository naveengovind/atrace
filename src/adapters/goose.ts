/**
 * Block Goose: ~/.local/share/goose/sessions/sessions.db (SQLite, WAL).
 * sessions(id, name, working_dir, updated_at, model_config_json, …); messages(role, content_json,
 * created_timestamp [epoch s], timestamp [row insert], metadata_json). Content: text, thinking,
 * toolRequest{id, toolCall.value{name, arguments}}, toolResponse{id, toolResult.value{content, isError}}.
 * 1-second precision; an assistant row's insert time ≈ the end of its LLM call.
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { TraceBuilder } from "../core/builder"
import { contentText, oneLine, parseTs } from "../core/format"
import { RebuildSession } from "../core/rebuild"
import type { Adapter, SessionRef } from "../core/session"
import { openReadonly } from "../core/sqlite"

const DB = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "goose", "sessions", "sessions.db")
const J = (s: any) => {
  try {
    return typeof s === "string" ? JSON.parse(s) : (s ?? {})
  } catch {
    return {}
  }
}

function build(ref: SessionRef) {
  const db = openReadonly(DB)
  try {
    const b = new TraceBuilder(`session:${ref.id}`, ref.title)
    const rows = db.query("select id, message_id, role, content_json, created_timestamp, timestamp, metadata_json from messages where session_id = ? order by created_timestamp, id").all(ref.id) as any[]
    let prev: number | null = null
    for (const r of rows) {
      const created = parseTs(r.created_timestamp)
      const inserted = parseTs(r.timestamp) ?? created
      const content: any[] = J(r.content_json)
      const meta = J(r.metadata_json)
      if (r.role === "user") {
        const results = content.filter((c) => c.type === "toolResponse")
        for (const c of results) {
          const v = c.toolResult?.value ?? {}
          b.toolResult(c.id, created ?? inserted, { output: contentText(v.content ?? c.toolResult), error: c.toolResult?.status === "error" || !!v.isError })
        }
        const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n")
        if (text && meta.userVisible !== false) b.prompt(created, text, { id: String(r.id) })
      } else if (r.role === "assistant") {
        const id = `${ref.id}:${r.id}`
        const u = meta.usage
        const sp = b.llm(id, inserted, {
          start: prev ?? created ?? undefined, model: ref.loc.model,
          usage: u ? { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cacheReadTokens ?? 0, cacheWrite: 0, reasoning: 0 } : undefined,
        })
        sp.attrs.timing = "inferred"
        for (const c of content) {
          if (c.type === "text") b.llm(id, null, { text: c.text })
          else if (c.type === "thinking") b.llm(id, null, { thinking: c.thinking ?? c.text })
          else if (c.type === "toolRequest") {
            const v = c.toolCall?.value ?? {}
            b.toolCall(c.id, inserted, v.name ?? "tool", v.arguments, { llmId: id })
          }
        }
      }
      prev = inserted ?? created ?? prev
    }
    return { root: b.root, meta: { title: ref.title, cwd: ref.cwd, model: ref.loc.model, version: "Goose", notes: ["Goose records 1-second timestamps; LLM start times are inferred"] } }
  } finally {
    db.close()
  }
}

export const goose: Adapter = {
  id: "goose",
  label: "Goose",
  color: "#facc15",
  discover() {
    if (!existsSync(DB)) return []
    const db = openReadonly(DB)
    try {
      const rows = db.query("select * from sessions").all() as any[]
      return rows
        .filter((r) => !r.parent_session_id && !["sub_agent", "hidden"].includes(r.session_type))
        .map((r) => ({
          agent: "goose" as const, id: String(r.id), title: oneLine(r.name || r.description || "(untitled)", 120), cwd: r.working_dir ?? "",
          updated: parseTs(r.updated_at) ?? 0, size: 0, loc: { model: J(r.model_config_json).model_name ?? r.provider_name },
        }))
    } finally {
      db.close()
    }
  },
  open(ref) {
    const stamp = () => {
      const db = openReadonly(DB)
      try {
        const r = db.query("select updated_at u, (select count(*) from messages where session_id = ?) n from sessions where id = ?").get(ref.id, ref.id) as any
        return { token: `${r?.u}:${r?.n}`, time: parseTs(r?.u) ?? 0 }
      } finally {
        db.close()
      }
    }
    return new RebuildSession(ref, () => [DB], () => build(ref), stamp)
  },
}
