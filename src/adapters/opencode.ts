/**
 * OpenCode: ~/.local/share/opencode/opencode.db (SQLite, WAL).
 *  v2 (2.x):  session_v2 + session_message(type, data, seq)  — one assistant row = one LLM step;
 *             tool calls carry their own state + time{created, ran, completed}.
 *  legacy:    session + message + part (step-start / step-finish / text / reasoning / tool parts).
 * Child sessions (parent_id) are subagents, nested under the `task` call whose metadata names them.
 * LLM end = time.streamed, else the latest content time — never time.completed (written after tools run).
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import type { Database } from "bun:sqlite"
import { TraceBuilder, linkChild } from "../core/builder"
import { contentText, extractImages, oneLine, parseTs } from "../core/format"
import { RebuildSession } from "../core/rebuild"
import type { Adapter, SessionRef } from "../core/session"
import { openReadonly } from "../core/sqlite"
import type { Span } from "../core/span"

const DB = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", "opencode.db")

let shared: Database | null = null
function db(): Database {
  if (!shared) shared = openReadonly(DB)
  return shared
}

const j = (s: any) => {
  if (s == null) return {}
  if (typeof s !== "string") return s
  try {
    return JSON.parse(s)
  } catch {
    return {}
  }
}

function modelName(m: any): string | undefined {
  const o = j(m)
  return o?.id ? (o.providerID ? `${o.providerID}/${o.id}` : o.id) : o?.modelID ?? undefined
}

function usage(t: any) {
  if (!t) return undefined
  return { input: t.input ?? 0, cacheRead: t.cache?.read ?? 0, cacheWrite: t.cache?.write ?? 0, output: t.output ?? 0, reasoning: t.reasoning ?? 0 }
}

function toolOutput(state: any): string {
  if (!state) return ""
  if (state.content) return contentText(state.content)
  if (state.output != null) return typeof state.output === "string" ? state.output : JSON.stringify(state.output)
  return state.metadata?.output ?? ""
}

function childOf(state: any): string | undefined {
  return state?.metadata?.sessionId ?? state?.metadata?.sessionID ?? state?.metadata?.session_id
}

function isV2(id: string) {
  return !!db().query("select 1 from session_v2 where id = ?").get(id)
}

/** Build one session (and its child sessions, recursively) into builder `b`. */
function buildInto(b: TraceBuilder, sid: string, depth: number, onChild: (toolSpan: Span, childId: string) => void) {
  if (isV2(sid)) buildV2(b, sid, onChild)
  else buildLegacy(b, sid, onChild)
}

function buildV2(b: TraceBuilder, sid: string, onChild: (t: Span, c: string) => void) {
  const rows = db().query("select id, type, seq, data from session_message where session_id = ? order by seq").all(sid) as any[]
  for (const r of rows) {
    const d = j(r.data)
    const created = parseTs(d.time?.created)
    switch (r.type) {
      case "user":
        b.prompt(created, d.text ?? contentText(d.content) ?? "", { id: r.id, images: extractImages(d.files ?? d.content) })
        break
      case "synthetic":
        b.note(created, "injected", d.text ?? contentText(d.content) ?? "", { id: r.id })
        break
      case "compaction":
        b.note(created, "compaction", d.summary ?? d.reason ?? "context compacted", { id: r.id })
        break
      case "model-switched":
        b.note(created, "model switched", `${modelName(d.previous) ?? "?"} → ${modelName(d.model) ?? "?"}`, { id: r.id })
        break
      case "idle":
        if (d.outcome === "interrupted") b.interrupt(created)
        b.turnEnd(created)
        break
      case "assistant": {
        const content: any[] = d.content ?? []
        let end = parseTs(d.time?.streamed)
        if (end == null)
          for (const c of content) {
            // a tool's time.completed is when the tool finished, not when the model emitted it
            const t = c.type === "tool" ? parseTs(c.time?.created) : (parseTs(c.time?.completed) ?? parseTs(c.time?.created))
            if (t != null && (end == null || t > end)) end = t
          }
        end ??= created
        const id = `${sid}:${r.id}`
        b.llm(id, end, {
          start: created, model: modelName(d.model), usage: usage(d.tokens), stopReason: d.finish,
          error: d.error ? `${d.error.type ?? "error"}: ${d.error.message ?? ""}` : undefined,
          attrs: { ...(d.cost ? { cost: `$${Number(d.cost).toFixed(4)}` } : {}), ...(d.agent ? { agentName: d.agent } : {}) },
        })
        for (const c of content) {
          if (c.type === "text") b.llm(id, null, { text: c.text })
          else if (c.type === "reasoning") b.llm(id, null, { thinking: c.text || "[encrypted reasoning]" })
          else if (c.type === "tool") {
            const st = c.state ?? {}
            const t0 = parseTs(c.time?.ran) ?? parseTs(c.time?.created) ?? end
            const sp = b.toolCall(c.id ?? b.nextId("tool"), parseTs(c.time?.created) ?? end, c.name ?? "tool", st.input, { llmId: id, start: t0 })
            if (st.status === "completed" || st.status === "error") {
              const exit = st.metadata?.exit
              b.toolResult(sp.id, parseTs(c.time?.completed) ?? end, {
                output: toolOutput(st),
                error: st.status === "error" ? (st.error?.message ?? "error") : exit != null && exit !== 0,
                meta: exit != null ? { exitCode: exit } : undefined,
              })
            }
            const child = childOf(st)
            if (child) onChild(sp, child)
          }
        }
        break
      }
      default:
        b.touch(created)
    }
  }
}

function buildLegacy(b: TraceBuilder, sid: string, onChild: (t: Span, c: string) => void) {
  const msgs = db().query("select id, data, time_created from message where session_id = ? order by time_created, id").all(sid) as any[]
  const parts = db().query("select message_id, data, time_created from part where session_id = ? order by time_created, id").all(sid) as any[]
  const byMsg = new Map<string, any[]>()
  for (const p of parts) {
    const arr = byMsg.get(p.message_id) ?? []
    arr.push({ ...j(p.data), _t: parseTs(p.time_created) })
    byMsg.set(p.message_id, arr)
  }
  for (const m of msgs) {
    const d = j(m.data)
    const ps = byMsg.get(m.id) ?? []
    const created = parseTs(d.time?.created) ?? parseTs(m.time_created)
    if (d.role === "user") {
      const text = ps.filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\n")
      b.prompt(created, text || "(empty prompt)", { id: m.id })
      continue
    }
    if (d.role !== "assistant") continue
    const fin = ps.find((p) => p.type === "step-finish")
    const end = fin?._t ?? parseTs(d.time?.completed) ?? created
    const id = `${sid}:${m.id}`
    b.llm(id, end, {
      start: created, model: d.modelID ? (d.providerID ? `${d.providerID}/${d.modelID}` : d.modelID) : undefined,
      usage: usage(d.tokens ?? fin?.tokens), stopReason: d.finish ?? fin?.reason,
      error: d.error ? `${d.error.name ?? "error"}${d.error.data?.message ? ": " + d.error.data.message : ""}` : undefined,
      attrs: d.cost ? { cost: `$${Number(d.cost).toFixed(4)}` } : undefined,
    })
    for (const p of ps) {
      if (p.type === "text" && !p.synthetic) b.llm(id, null, { text: p.text })
      else if (p.type === "reasoning") b.llm(id, null, { thinking: p.text || "[encrypted reasoning]" })
      else if (p.type === "tool") {
        const st = p.state ?? {}
        const sp = b.toolCall(p.callID ?? b.nextId("tool"), parseTs(st.time?.start) ?? p._t, p.tool ?? "tool", st.input, { llmId: id })
        if (st.status === "completed" || st.status === "error") {
          const exit = st.metadata?.exit
          b.toolResult(sp.id, parseTs(st.time?.end) ?? p._t, {
            output: toolOutput(st), error: st.status === "error" ? String(st.error ?? "error") : exit != null && exit !== 0,
            meta: exit != null ? { exitCode: exit } : undefined,
          })
        }
        const child = childOf(st)
        if (child) onChild(sp, child)
      } else if (p.type === "compaction") b.note(p._t, "compaction", "context compacted")
    }
  }
}

function build(ref: SessionRef) {
  const b = new TraceBuilder(`session:${ref.id}`, ref.title)
  const seen = new Set<string>([ref.id])
  const attach = (host: Span, childId: string) => {
    if (seen.has(childId)) return
    seen.add(childId)
    const row = (db().query("select title, agent from session_v2 where id = ?").get(childId) ??
      db().query("select title, agent from session where id = ?").get(childId)) as any
    if (!row) return
    const cb = new TraceBuilder(`agent:${childId}`, row.title ?? childId, true)
    buildInto(cb, childId, 1, attach)
    cb.root.start = cb.firstTs
    cb.root.end = cb.lastTs
    cb.root.attrs.agentType = row.agent ?? "subagent"
    linkChild(host, cb.root, `${row.agent ?? "subagent"} · ${oneLine(String(row.title ?? childId).replace(/\s*\(@\w+ subagent\)$/, ""), 60)}`)
  }
  buildInto(b, ref.id, 0, attach)
  return {
    root: b.root,
    meta: { title: ref.title, cwd: ref.cwd, model: ref.loc.model, version: ref.loc.version ? `OpenCode ${ref.loc.version}` : "OpenCode" },
  }
}

export const opencode: Adapter = {
  id: "opencode",
  label: "OpenCode",
  color: "#f5a742",
  discover() {
    if (!existsSync(DB)) return []
    const out: SessionRef[] = []
    const v2 = db().query(
      `select s.id, s.title, s.directory, s.model, s.version, s.time_updated, s.tokens_input + s.tokens_output as tok
       from session_v2 s where s.parent_id is null`,
    ).all() as any[]
    const ids = new Set<string>()
    for (const r of v2) {
      ids.add(r.id)
      out.push({ agent: "opencode", id: r.id, title: r.title || "(untitled)", cwd: r.directory ?? "", updated: (r.time_updated ?? 0) / 1000, size: 0, loc: { model: modelName(r.model), version: r.version } })
    }
    const legacy = db().query(`select id, title, directory, model, version, time_updated from session where parent_id is null`).all() as any[]
    for (const r of legacy) {
      if (ids.has(r.id)) continue
      out.push({ agent: "opencode", id: r.id, title: r.title || "(untitled)", cwd: r.directory ?? "", updated: (r.time_updated ?? 0) / 1000, size: 0, loc: { model: modelName(r.model), version: r.version } })
    }
    return out
  },
  open(ref) {
    const stamp = () => {
      const r = (db().query("select time_updated t from session_v2 where id = ?").get(ref.id) ??
        db().query("select time_updated t from session where id = ?").get(ref.id)) as any
      const n = (db().query("select count(*) n from session_message where session_id = ?").get(ref.id) as any)?.n ?? 0
      return { token: `${r?.t}:${n}`, time: (r?.t ?? 0) / 1000 }
    }
    return new RebuildSession(ref, () => [DB], () => build(ref), stamp)
  },
}
