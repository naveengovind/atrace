/**
 * Grok Build (the `grok` CLI, which replaces Cursor CLI): $GROK_HOME/agent-host/sessions/<id>/
 *   meta.json       title, workspacePaths, createdAtMs / updatedAtMs, latestRootBlobIdHex
 *   session.sqlite  cursorDiskKV: content-addressed blobs `agentKv:blob:<sha256>`; ItemTable: session manifest
 *   usage.json      tokens per turn (and per model), not per model call
 *   grok-session-model  the model in use
 * Grok Build runs Cursor's agent, so the blobs and the root blob are Cursor's format: the shared decoder in
 * cursor.ts rebuilds the conversation; this file only finds the files around it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { RebuildSession } from "../core/rebuild"
import { mtimeOf, safeJson, type Adapter, type SessionRef } from "../core/session"
import { openReadonly } from "../core/sqlite"
import type { Span } from "../core/span"
import { buildFromStore, type AgentStore } from "./cursor"

const home = () => process.env.GROK_HOME || join(homedir(), ".grok")
const sessionsDir = () => join(home(), "agent-host", "sessions")

/** sha256 of nothing: the root of a session that never got a message */
const EMPTY_ROOT = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

const readText = (p: string) => {
  try {
    return readFileSync(p, "utf8").trim()
  } catch {
    return ""
  }
}
const readJson = (p: string) => safeJson(readText(p)) ?? {}

/** The parent session a subagent's session points at, if its metadata names one. */
const parentOf = (m: any): string | undefined => m.parentSessionId ?? m.parentAgentId ?? m.subagentInfo?.parentAgentId ?? m.parent?.sessionId

function grokStore(dir: string): AgentStore {
  const db = openReadonly(join(dir, "session.sqlite"))
  const meta = readJson(join(dir, "meta.json"))
  // the manifest in the database is written with the blobs; meta.json can trail it
  const manifest = safeJson(String((db.query("select value from ItemTable where key = 'agentHost:sessionManifest'").get() as any)?.value ?? "")) ?? {}
  const model = readText(join(dir, "grok-session-model")).split("\n")[0] || undefined
  return {
    meta: { latestRootBlobId: manifest.latestRootBlobIdHex ?? meta.latestRootBlobIdHex, agentId: meta.sessionId, name: meta.title, lastUsedModel: model },
    blob: (id) => {
      const v = (db.query("select value from cursorDiskKV where key = ?").get(`agentKv:blob:${id}`) as any)?.value
      return v == null ? undefined : typeof v === "string" ? new TextEncoder().encode(v) : v
    },
    child: (agentId) => (existsSync(join(sessionsDir(), agentId, "session.sqlite")) ? grokStore(join(sessionsDir(), agentId)) : null),
    orphans: () => {
      const out: ReturnType<AgentStore["orphans"]> = []
      if (!meta.sessionId) return out
      for (const kid of safeReaddir(sessionsDir())) {
        if (kid === meta.sessionId) continue
        const km = readJson(join(sessionsDir(), kid, "meta.json"))
        if (parentOf(km) !== meta.sessionId || !existsSync(join(sessionsDir(), kid, "session.sqlite"))) continue
        out.push({ id: kid, title: km.title, typeName: km.subagentType ?? km.agentType, toolCallId: km.toolCallId, store: () => grokStore(join(sessionsDir(), kid)) })
      }
      return out
    },
    close: () => db.close(),
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function build(dir: string, ref: SessionRef) {
  const store = grokStore(dir)
  try {
    const out = buildFromStore(store, ref, false, "Grok Build")
    // Grok records tokens per turn: put each turn's totals on its last model call (aggregates stay right)
    const usage = readJson(join(dir, "usage.json"))
    const turns: any[] = Array.isArray(usage.turns) ? usage.turns : []
    let applied = false
    // model calls are inferred from step order; Grok knows the real count per turn, so fold extra empty ones
    turns.forEach((t, i) => {
      const llms = out.turnLlms[i]
      if (llms && typeof t.modelCalls === "number") out.turnLlms[i] = foldExtraCalls(llms, t.modelCalls)
    })
    turns.forEach((t, i) => {
      const llm = out.turnLlms[i]?.[out.turnLlms[i]!.length - 1]
      if (!llm) return
      const cached = t.cachedReadTokens ?? 0, created = t.cacheCreationTokens ?? 0
      llm.attrs.usage = { input: Math.max(0, (t.inputTokens ?? 0) - cached - created), cacheRead: cached, cacheWrite: created, output: t.outputTokens ?? 0, reasoning: t.reasoningTokens ?? 0 }
      llm.attrs.usageScope = `turn total (${t.modelCalls ?? "?"} model calls; Grok records tokens per turn)`
      applied = true
    })
    if (applied) out.meta.notes = [...(out.meta.notes ?? []).filter((n: string) => !/does not record per-call tokens/.test(n)), "Tokens are recorded per turn: each turn's total sits on its last model call"]
    out.meta.version = "Grok Build"
    return out
  } finally {
    store.close()
  }
}

/**
 * A model call inferred between two tool batches that said nothing (no text, no thinking) is usually the
 * same call's next tools. While there are more inferred calls than the turn really made, merge those into
 * the call before them. Returns the turn's model calls after merging.
 */
function foldExtraCalls(llms: Span[], real: number): Span[] {
  const kept = [...llms]
  for (let k = kept.length - 1; k > 0 && kept.length > Math.max(1, real); k--) {
    const sp = kept[k]!
    const said = (sp.attrs.text ?? []).some(Boolean) || (sp.attrs.thinking ?? []).some(Boolean)
    if (said || !sp.parent) continue
    const prev = kept[k - 1]!
    for (const c of sp.parent.children) if (c.attrs.llm === sp.id) (c.attrs.llm = prev.id), prev.attrs.calls?.push(c.attrs.tool)
    sp.parent.children.splice(sp.parent.children.indexOf(sp), 1)
    if (sp.end != null && (prev.end == null || sp.end > prev.end)) prev.end = sp.end
    kept.splice(k, 1)
  }
  return kept
}

export const grok: Adapter = {
  id: "grok",
  label: "Grok Build",
  color: "#d4d4d4",
  discover() {
    const out: SessionRef[] = []
    const root = sessionsDir()
    if (!existsSync(root)) return out
    const metas = new Map<string, any>()
    for (const id of safeReaddir(root)) metas.set(id, readJson(join(root, id, "meta.json")))
    for (const [id, m] of metas) {
      const dir = join(root, id)
      const db = join(dir, "session.sqlite")
      if (!existsSync(db)) continue
      if (!m.latestRootBlobIdHex || m.latestRootBlobIdHex === EMPTY_ROOT) continue // never got a message
      // a subagent's session is shown under its parent when the parent is here
      const parent = parentOf(m)
      if (parent && metas.has(parent)) continue
      let size = 0
      try {
        size = statSync(db).size + (existsSync(db + "-wal") ? statSync(db + "-wal").size : 0)
      } catch {}
      const updated = Math.max((m.updatedAtMs ?? m.createdAtMs ?? 0) / 1000, mtimeOf(db), mtimeOf(db + "-wal"))
      out.push({ agent: "grok", id, title: (parent ? "[subagent] " : "") + (m.title || "(untitled)"), cwd: m.workspacePaths?.[0] ?? "", updated, size, loc: { dir } })
    }
    return out
  },
  open(ref) {
    const dir = ref.loc.dir
    const db = join(dir, "session.sqlite")
    return new RebuildSession(ref, () => [db, db + "-wal", join(dir, "meta.json"), join(dir, "usage.json")], () => build(dir, ref))
  },
}
