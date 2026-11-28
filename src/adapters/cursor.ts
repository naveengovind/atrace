/**
 * Cursor CLI (cursor-agent): ~/.cursor/chats/<md5(cwd)>/<agentId>/store.db  + meta.json
 * store.db = meta(key,value) + content-addressed blobs(id=sha256, data). meta['0'] is hex JSON with
 * latestRootBlobId. Root (protobuf): 1* = JSON model messages (AI-SDK shape), 8* = turn structures.
 * Turn: {1 agent_turn {1 user_message ref, 2* step refs, 3 request_id}}; user message 25 = started ms.
 * Step oneof: 1 assistant text {1 text, 2 start, 3 end}, 3 thinking {1 text, 2 dur, 3 start, 4 end},
 * 2 tool call {<tool type field>: {1 args, 2 result}, 57 id, 59 start ms, 60 end ms}.
 * Timings exist only in newer CLI builds; LLM call boundaries are inferred from the step sequence.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { homedir } from "node:os"
import { TraceBuilder, linkChild } from "../core/builder"
import { contentText, oneLine, parseTs } from "../core/format"
import { hex, pbAll, pbBytes, pbNum, pbStr, pbTry, type PbField } from "../core/protobuf"
import { RebuildSession } from "../core/rebuild"
import { mtimeOf, safeJson, type Adapter, type SessionRef } from "../core/session"
import { openReadonly } from "../core/sqlite"
import type { Span } from "../core/span"

const ROOT = join(homedir(), ".cursor", "chats")

const TOOL_TYPES: Record<number, string> = {
  1: "Shell", 3: "Delete", 4: "Glob", 5: "Grep", 8: "Read", 9: "UpdateTodos", 12: "Edit", 13: "LS",
  15: "MCP", 18: "WebSearch", 19: "Task", 24: "Fetch", 34: "Truncated",
}

interface JsonTool {
  name: string
  args: any
  result?: string
  error?: boolean
}

function decodeMeta(db: any): any {
  const row = db.query("select value from meta where key = '0'").get() as any
  if (!row) return {}
  const v = String(row.value)
  return safeJson(/^[0-9a-f]+$/i.test(v) ? Buffer.from(v, "hex").toString("utf8") : v) ?? {}
}

function strings(fs: PbField[] | null, depth = 0): string[] {
  const out: string[] = []
  for (const x of fs ?? []) {
    if (!(x.v instanceof Uint8Array)) continue
    const s = Buffer.from(x.v).toString("utf8")
    if (/^[\x09\x0a\x0d\x20-\x7e -￿]*$/.test(s) && s.length > 0 && !s.includes("�")) out.push(s)
    else if (depth < 3) out.push(...strings(pbTry(x.v), depth + 1))
  }
  return out
}

function build(storePath: string, ref: SessionRef, flat: boolean, depth = 0): { root: Span; meta: any } {
  const db = openReadonly(storePath)
  try {
    const meta = decodeMeta(db)
    const blob = (id: string): Uint8Array | undefined => (db.query("select data from blobs where id = ?").get(id) as any)?.data
    const refBlob = (v: any) => (v instanceof Uint8Array && v.length === 32 ? blob(hex(v)) : undefined)
    const b = new TraceBuilder(`${flat ? "agent" : "session"}:${meta.agentId ?? ref.id}`, meta.name ?? ref.title, flat)
    const notes: string[] = []
    const rootFs = pbTry(meta.latestRootBlobId ? blob(meta.latestRootBlobId) : undefined)
    if (!rootFs) {
      notes.push("root blob missing; nothing to show")
      return { root: b.root, meta: { title: ref.title, notes } }
    }
    // JSON model messages → tool names/args/results and model name by tool-call id
    const tools = new Map<string, JsonTool>()
    let model: string | undefined = meta.lastUsedModel
    for (const v of pbAll(rootFs, 1)) {
      const data = refBlob(v)
      if (!data) continue
      const m = safeJson(Buffer.from(data).toString("utf8"))
      if (!m) continue
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c.type === "tool-call") tools.set(c.toolCallId, { name: c.toolName, args: c.args })
        else if (c.type === "reasoning" && c.providerOptions?.cursor?.modelName) model = c.providerOptions.cursor.modelName
        else if (c.type === "tool-result") {
          const t: JsonTool = tools.get(c.toolCallId) ?? { name: c.toolName, args: undefined }
          const hl = m.providerOptions?.cursor?.highLevelToolCallResult
          t.result = typeof c.result === "string" ? c.result : contentText(c.result) || JSON.stringify(c.result ?? "")
          t.error = !!hl?.isError || (hl?.output && !hl.output.success)
          tools.set(c.toolCallId, t)
        }
      }
    }
    const turns = pbAll(rootFs, 8)
    if (!turns.length && pbAll(rootFs, 2).length) notes.push("legacy (2025) Cursor store layout: not supported yet")
    let anyTiming = false
    let llmN = 0
    for (const tv of turns) {
      const turnFs = pbTry(refBlob(tv))
      const agentTurn = pbTry(pbBytes(turnFs, 1))
      if (!agentTurn) {
        const shell = pbTry(pbBytes(turnFs, 2))
        if (shell) b.note(null, "shell turn", strings(shell).join("\n"))
        continue
      }
      const um = pbTry(refBlob(pbBytes(agentTurn, 1)))
      const userStart = parseTs(pbNum(um, 25))
      const text = (pbStr(um, 1) ?? "").replace(/<\/?user_query>/g, "").trim()
      b.prompt(userStart, text || "(prompt)", { forceNewTurn: true, id: pbStr(agentTurn, 3) })
      let lastInput = userStart
      let cur = null as Span | null
      let prevWasTool = false
      let toolsMaxEnd: number | null = null
      const newLlm = (start: number | null) => {
        cur = b.llm(`${b.root.id}:llm:${++llmN}`, start, { start: start ?? undefined, model })
        cur.attrs.timing = "inferred"
        return cur
      }
      for (const sv of pbAll(agentTurn, 2)) {
        const st = pbTry(refBlob(sv))
        const asst = pbTry(pbBytes(st, 1))
        const think = pbTry(pbBytes(st, 3))
        const call = pbTry(pbBytes(st, 2))
        if (asst || think) {
          const s = parseTs(pbNum(asst ?? think, asst ? 2 : 3))
          const e = parseTs(pbNum(asst ?? think, asst ? 3 : 4))
          if (s != null) anyTiming = true
          if (!cur || prevWasTool) {
            lastInput = toolsMaxEnd ?? lastInput
            newLlm(lastInput)
          }
          b.llm(cur!.id, e ?? s, asst ? { text: pbStr(asst, 1) } : { thinking: pbStr(think, 1) })
          if (think && pbNum(think, 2)) cur!.attrs.thinkingMs = (cur!.attrs.thinkingMs ?? 0) + pbNum(think, 2)!
          prevWasTool = false
        } else if (call) {
          const s = parseTs(pbNum(call, 59))
          const e = parseTs(pbNum(call, 60))
          if (s != null) anyTiming = true
          // a tool that starts after every earlier tool finished means a new model round-trip
          const sequential = prevWasTool && s != null && toolsMaxEnd != null && s >= toolsMaxEnd
          if (!cur || sequential) {
            lastInput = toolsMaxEnd ?? lastInput
            newLlm(lastInput)
          }
          const c0 = cur as Span | null
          if (s != null && c0 && (c0.end == null || c0.end > s || !prevWasTool)) b.llm(c0.id, s)
          const typeField = call.find((x) => x.w === 2 && x.f < 57)
          const kind = typeField ? TOOL_TYPES[typeField.f] ?? `tool#${typeField.f}` : "tool"
          const inner = pbTry(typeField?.v as Uint8Array)
          const id = pbStr(call, 57) ?? `${b.root.id}:t:${b.nextId("t")}`
          const j = tools.get(id) ?? [...tools.entries()].find(([k]) => k.startsWith(id) || id.startsWith(k))?.[1]
          const argsPb = pbTry(pbBytes(inner, 1))
          const args = j?.args ?? (kind === "Shell" ? { command: pbStr(argsPb, 1), description: pbStr(argsPb, 15) } : { args: strings(argsPb).join(" ") })
          const sp = b.toolCall(id, s, j?.name ?? kind, args, { llmId: cur!.id })
          const resultPb = pbTry(pbBytes(inner, 2))
          b.toolResult(id, e, {
            output: j?.result ?? strings(resultPb).join("\n"),
            error: j?.error ?? false,
          })
          if (e != null) toolsMaxEnd = Math.max(toolsMaxEnd ?? e, e)
          if (kind === "Task") {
            const childId = pbStr(pbTry(pbBytes(resultPb, 1)), 2)
            const childStore = childId ? join(dirname(dirname(storePath)), childId, "store.db") : null
            if (childStore && existsSync(childStore) && depth < 4) {
              try {
                const child = build(childStore, ref, true, depth + 1)
                const taskArgs = pbTry(pbBytes(inner, 1))
                child.root.start = child.root.subtreeStart()
                child.root.end = child.root.subtreeEnd()
                child.root.attrs.agentType = pbStr(taskArgs, 3) ?? "subagent"
                linkChild(sp, child.root, `${pbStr(taskArgs, 3) ?? "subagent"} · ${oneLine(pbStr(taskArgs, 1) ?? childId!, 60)}`)
              } catch {}
            }
          }
          prevWasTool = true
        }
      }
      b.turnEnd(toolsMaxEnd ?? b.lastTs)
    }
    if (!anyTiming && turns.length) notes.push("this Cursor build recorded no per-step timestamps: structure only, no timeline")
    else notes.push("LLM call boundaries are inferred from step order; Cursor does not record per-call tokens")
    if (pbNum(rootFs, 37)) notes.push("conversation was compacted")
    return { root: b.root, meta: { title: meta.name && meta.name !== "New Agent" ? meta.name : ref.title, cwd: ref.cwd, model, version: "Cursor CLI", notes } }
  } finally {
    db.close()
  }
}

export const cursor: Adapter = {
  id: "cursor",
  label: "Cursor CLI",
  color: "#9ca3af",
  discover() {
    const out: SessionRef[] = []
    if (!existsSync(ROOT)) return out
    for (const h of readdirSync(ROOT)) {
      let agents: string[]
      try {
        agents = readdirSync(join(ROOT, h))
      } catch {
        continue
      }
      for (const a of agents) {
        const dir = join(ROOT, h, a)
        const store = join(dir, "store.db")
        if (!existsSync(store)) continue
        let m: any = {}
        try {
          m = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"))
        } catch {}
        if (m.isSubagent) continue
        const size = (() => {
          try {
            return statSync(store).size + (existsSync(store + "-wal") ? statSync(store + "-wal").size : 0)
          } catch {
            return 0
          }
        })()
        const updated = Math.max(mtimeOf(store), mtimeOf(store + "-wal"), (m.updatedAtMs ?? 0) / 1000)
        out.push({ agent: "cursor", id: a, title: m.title && m.title !== "New Agent" ? m.title : "(untitled)", cwd: m.cwd ?? "", updated, size, loc: { store } })
      }
    }
    return out
  },
  open(ref) {
    const s = ref.loc.store
    return new RebuildSession(ref, () => [s, s + "-wal"], () => build(s, ref, false))
  },
}
