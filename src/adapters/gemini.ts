/**
 * Gemini CLI: ~/.gemini/tmp/<sha256(projectRoot)>/chats/session-*.json — one JSON object per file,
 * rewritten whole on every update; one session (sessionId) can span several files (/clear, compression).
 * User timestamp ≈ request start; gemini timestamp = stream end. Tool calls are not recorded by
 * gemini-cli 0.5 (a `toolCalls` array is accepted if a newer version writes it), and LLM calls that only
 * issue tools write no record, so call counts and tokens are lower bounds.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { TraceBuilder } from "../core/builder"
import { contentText, oneLine, parseTs } from "../core/format"
import { RebuildSession } from "../core/rebuild"
import type { Adapter, SessionRef } from "../core/session"

const ROOT = join(homedir(), ".gemini", "tmp")

/** macOS privacy-protected home folders: reading them from an app (e.g. inside Orca) raises a permission prompt. */
const PROTECTED = new Set(["Library", "Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music", "Public", "Applications"])

let hashMap: Map<string, string> | null = null
/** projectHash is sha256 of the project path: map it back by hashing likely candidates. */
function projectPath(hash: string): string {
  if (!hashMap) {
    hashMap = new Map()
    const home = homedir()
    const cands = new Set<string>([home, "/"])
    const addKids = (dir: string, depth: number) => {
      if (depth < 0) return
      let kids: string[] = []
      try {
        kids = readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !(dir === home && PROTECTED.has(d.name)) && d.name !== "node_modules")
          .map((d) => join(dir, d.name))
      } catch {
        return
      }
      for (const k of kids) {
        cands.add(k)
        addKids(k, depth - 1)
      }
    }
    addKids(home, 2)
    for (const c of cands) hashMap.set(createHash("sha256").update(c).digest("hex"), c)
  }
  return hashMap.get(hash) ?? ""
}

interface GemFile {
  path: string
  data: any
}

function readChat(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"))
}

function build(ref: SessionRef) {
  const files: GemFile[] = (ref.loc.files as string[]).map((p) => ({ path: p, data: readChat(p) }))
  files.sort((a, b) => (parseTs(a.data.startTime) ?? 0) - (parseTs(b.data.startTime) ?? 0))
  const b = new TraceBuilder(`session:${ref.id}`, ref.title)
  let first = ""
  let model: string | undefined
  files.forEach((f, fi) => {
    if (fi > 0) b.note(parseTs(f.data.startTime), "new chat file", "chat history reset or compressed (/clear or compression)")
    let prevTs: number | null = null
    for (const m of f.data.messages ?? []) {
      const ts = parseTs(m.timestamp)
      if (m.type === "user") {
        const text = contentText(m.content)
        first ||= text
        b.prompt(ts, text, { id: m.id })
      } else if (m.type === "gemini") {
        model = m.model ?? model
        const tk = m.tokens
        const thoughts = (m.thoughts ?? []).map((t: any) => `${t.subject ? t.subject + ": " : ""}${t.description ?? ""}`).join("\n")
        b.llm(m.id, ts, {
          start: prevTs ?? undefined,
          model: m.model,
          text: typeof m.content === "string" ? m.content : contentText(m.content),
          thinking: thoughts || undefined,
          usage: tk ? { input: Math.max(0, (tk.input ?? 0) - (tk.cached ?? 0)), cacheRead: tk.cached ?? 0, cacheWrite: 0, output: tk.output ?? 0, reasoning: tk.thoughts ?? 0 } : undefined,
        }).attrs.timing = "inferred"
        for (const tc of m.toolCalls ?? []) {
          const end = parseTs(tc.timestamp)
          b.toolCall(tc.id, ts, tc.name ?? tc.displayName ?? "tool", tc.args, { llmId: m.id })
          b.toolResult(tc.id, end ?? ts, {
            output: typeof tc.resultDisplay === "string" ? tc.resultDisplay : contentText(tc.result),
            error: tc.status && tc.status !== "success" ? String(tc.status) : false,
          })
        }
      }
      prevTs = ts
    }
  })
  return {
    root: b.root,
    meta: {
      title: oneLine(first, 100) || ref.title, cwd: ref.cwd, model, version: "Gemini CLI",
      notes: [
        "Gemini CLI does not record tool calls, and model calls that only request tools are not written: counts and tokens are lower bounds",
        "LLM start times are inferred from the previous message",
      ],
    },
  }
}

export const gemini: Adapter = {
  id: "gemini",
  label: "Gemini CLI",
  color: "#4796e3",
  discover() {
    const out: SessionRef[] = []
    if (!existsSync(ROOT)) return out
    const bySession = new Map<string, { files: string[]; updated: number; size: number; hash: string; title: string }>()
    for (const hash of readdirSync(ROOT)) {
      const chats = join(ROOT, hash, "chats")
      if (!existsSync(chats)) continue
      for (const f of readdirSync(chats)) {
        if (!f.startsWith("session-") || !f.endsWith(".json")) continue
        const p = join(chats, f)
        let data: any
        try {
          data = readChat(p)
        } catch {
          continue
        }
        const sid = data.sessionId ?? f
        const st = statSync(p)
        const e = bySession.get(sid) ?? { files: [], updated: 0, size: 0, hash, title: "" }
        e.files.push(p)
        e.updated = Math.max(e.updated, st.mtimeMs / 1000)
        e.size += st.size
        if (!e.title) {
          const u = (data.messages ?? []).find((m: any) => m.type === "user")
          if (u) e.title = oneLine(contentText(u.content), 120)
        }
        bySession.set(sid, e)
      }
    }
    for (const [sid, e] of bySession)
      out.push({ agent: "gemini", id: sid, title: e.title || "(untitled)", cwd: projectPath(e.hash), updated: e.updated, size: e.size, loc: { files: e.files } })
    return out
  },
  open(ref) {
    return new RebuildSession(ref, () => ref.loc.files, () => build(ref))
  },
}
