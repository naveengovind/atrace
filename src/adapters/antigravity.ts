/**
 * Google Antigravity CLI (agy): ~/.gemini/antigravity-cli/conversations/<id>.db, indexed by
 * conversation_summaries.db (shared with the IDE; filter app_data_dir='antigravity-cli').
 * steps(idx, step_type, metadata, step_payload): protobuf. Metadata timestamps: 1 created, 8 completed,
 * 32 started, 4 tool_call {1 id, 2 name, 3 args json}. Payload oneof by type: 19 user input {1 query},
 * 20 planner {1 response, 3 thinking, 7 tool_calls}, 24 error, 30 checkpoint, …
 * gen_metadata: one row per LLM call with usage + model. IDE conversations (.pb) are not decodable.
 */
import { existsSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { TraceBuilder } from "../core/builder"
import { oneLine, parseTs } from "../core/format"
import { pbAll, pbBytes, pbNum, pbStr, pbTimestamp, pbTry, type PbField } from "../core/protobuf"
import { RebuildSession } from "../core/rebuild"
import { mtimeOf, safeJson, type Adapter, type SessionRef } from "../core/session"
import { openReadonly } from "../core/sqlite"

const BASE = join(homedir(), ".gemini", "antigravity-cli")

const TYPE_NAMES: Record<number, string> = {
  7: "grep_search", 8: "view_file", 9: "list_dir", 21: "run_command", 38: "mcp_tool", 127: "invoke_subagent",
}

function readable(fs: PbField[] | null, depth = 0): string[] {
  const out: string[] = []
  for (const x of fs ?? []) {
    if (!(x.v instanceof Uint8Array) || x.v.length === 0) continue
    const s = Buffer.from(x.v).toString("utf8")
    if (!s.includes("�") && /^[\t\n\r\x20-\x7e -￿]+$/.test(s) && s.length > 1) out.push(s)
    else if (depth < 3) out.push(...readable(pbTry(x.v), depth + 1))
  }
  return out
}

function durationSec(b: Uint8Array | undefined): number {
  const fs = pbTry(b)
  return (pbNum(fs, 1) ?? 0) + (pbNum(fs, 2) ?? 0) / 1e9
}

function build(ref: SessionRef) {
  const db = openReadonly(ref.loc.db)
  try {
    const b = new TraceBuilder(`session:${ref.id}`, ref.title)
    // per-LLM-call metadata keyed by planner step index
    const gen = new Map<number, { usage?: any; model?: string; start?: number | null; end?: number | null }>()
    for (const r of db.query("select data from gen_metadata order by idx").all() as any[]) {
      const g = pbTry(r.data)
      const cm = pbTry(pbBytes(g, 1))
      const u = pbTry(pbBytes(cm, 4))
      const start = pbTimestamp(pbBytes(pbTry(pbBytes(cm, 9)), 4))
      const info = {
        usage: u ? { input: pbNum(u, 2) ?? 0, output: pbNum(u, 3) ?? 0, cacheWrite: pbNum(u, 4) ?? 0, cacheRead: pbNum(u, 5) ?? 0, reasoning: pbNum(u, 9) ?? 0 } : undefined,
        model: pbStr(cm, 21) ?? pbStr(cm, 19),
        start,
        end: start != null ? start + durationSec(pbBytes(cm, 11)) + durationSec(pbBytes(cm, 12)) : null,
      }
      const idxBytes = pbBytes(g, 2)
      const idxs: number[] = []
      if (idxBytes) {
        // packed varints
        let i = 0
        while (i < idxBytes.length) {
          let v = 0, mul = 1, x
          do {
            x = idxBytes[i++]!
            v += (x & 0x7f) * mul
            mul *= 128
          } while (x >= 0x80 && i < idxBytes.length)
          idxs.push(v)
        }
      } else for (const v of pbAll(g, 2)) if (typeof v === "number") idxs.push(v)
      for (const i of idxs) gen.set(i, info)
    }
    let model: string | undefined
    const usedGen = new Set<object>()
    const steps = db.query("select idx, step_type, status, metadata, step_payload from steps order by idx").all() as any[]
    for (const s of steps) {
      const md = pbTry(s.metadata)
      const created = pbTimestamp(pbBytes(md, 1))
      const started = pbTimestamp(pbBytes(md, 32))
      const completed = pbTimestamp(pbBytes(md, 8))
      const call = pbTry(pbBytes(md, 4))
      const payloadFs = pbTry(s.step_payload)
      const body = payloadFs?.find((x) => x.w === 2 && ![1, 4, 5].includes(x.f))
      const p = pbTry(body?.v as Uint8Array)
      switch (s.step_type) {
        case 14: {
          const q = pbStr(p, 1) || readable(pbTry(pbBytes(p, 3))).join("\n")
          b.prompt(created, q || "(input)", { id: `step:${s.idx}` })
          break
        }
        case 15: {
          const g = gen.get(s.idx)
          // one generator row can cover several planner steps; count its tokens once
          const usage = g && !usedGen.has(g) ? (usedGen.add(g), g.usage) : undefined
          model = g?.model ?? model
          const id = `step:${s.idx}`
          b.llm(id, g?.end ?? completed ?? created, {
            start: g?.start ?? created, model: g?.model ?? model, usage,
            text: pbStr(p, 1) || undefined, thinking: pbStr(p, 3) || undefined, stopReason: pbNum(p, 12) != null ? String(pbNum(p, 12)) : undefined,
          })
          for (const tc of pbAll(p, 7)) {
            const t = pbTry(tc as Uint8Array)
            const tid = pbStr(t, 1)
            if (!tid) continue
            b.toolCall(tid, completed ?? created, pbStr(t, 2) ?? "tool", safeJson(pbStr(t, 3) ?? "") ?? pbStr(t, 3), { llmId: id })
          }
          break
        }
        case 17: {
          const err = pbTry(pbBytes(p, 3))
          const msg = pbStr(err, 1) || pbStr(err, 2) || pbStr(err, 3) || "error"
          const tid = pbStr(call, 1)
          if (tid && b.tools.has(tid)) b.toolResult(tid, completed ?? created, { output: msg, error: msg, start: started ?? undefined })
          else b.note(created, "error", msg, { error: true })
          break
        }
        case 23:
          b.note(created, "checkpoint", readable(p).slice(0, 3).join("\n") || "checkpoint", { id: `step:${s.idx}` })
          break
        case 90:
        case 98:
          b.touch(created)
          break
        default: {
          const tid = pbStr(call, 1)
          const name = pbStr(call, 2) ?? TYPE_NAMES[s.step_type] ?? `step_${s.step_type}`
          const id = tid ?? `step:${s.idx}`
          if (!b.tools.has(id)) b.toolCall(id, started ?? created, name, safeJson(pbStr(call, 3) ?? "") ?? {})
          b.toolResult(id, completed ?? created, {
            start: started ?? undefined,
            output: readable(p).join("\n"),
            error: s.status === 7 ? "error" : false,
          })
        }
      }
    }
    return { root: b.root, meta: { title: ref.title, cwd: ref.cwd, model, version: "Antigravity CLI", notes: [] as string[] } }
  } finally {
    db.close()
  }
}

export const antigravity: Adapter = {
  id: "antigravity",
  label: "Antigravity",
  color: "#a78bfa",
  discover() {
    const idx = join(BASE, "conversation_summaries.db")
    if (!existsSync(idx)) return []
    const db = openReadonly(idx)
    try {
      const rows = db.query(
        "select conversation_id id, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id parent from conversation_summaries where app_data_dir = 'antigravity-cli'",
      ).all() as any[]
      const out: SessionRef[] = []
      for (const r of rows) {
        if (r.parent) continue
        const file = join(BASE, "conversations", `${r.id}.db`)
        if (!existsSync(file) || !r.step_count) continue
        let cwd = ""
        try {
          const ws = JSON.parse(r.workspace_uris || "[]")
          cwd = decodeURIComponent(String(ws[0] ?? "").replace(/^file:\/\//, ""))
        } catch {}
        const updated = parseTs(String(r.last_modified_time ?? "").replace(" ", "T")) ?? mtimeOf(file)
        out.push({ agent: "antigravity", id: r.id, title: oneLine(r.preview || "(untitled)", 120), cwd, updated, size: statSync(file).size, loc: { db: file } })
      }
      return out
    } finally {
      db.close()
    }
  },
  open(ref) {
    return new RebuildSession(ref, () => [ref.loc.db, ref.loc.db + "-wal"], () => build(ref))
  },
}
