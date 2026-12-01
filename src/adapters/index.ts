import type { Adapter, AgentId, SessionRef } from "../core/session"
import { claude } from "./claude"
import { codex } from "./codex"
import { opencode } from "./opencode"
import { cursor } from "./cursor"
import { antigravity } from "./antigravity"
import { droid } from "./droid"
import { goose } from "./goose"
import { gemini } from "./gemini"
import { pi } from "./pi"
import { grok } from "./grok"

export const ADAPTERS: Adapter[] = [claude, codex, opencode, cursor, grok, antigravity, gemini, pi, droid, goose]

export function adapterFor(id: AgentId): Adapter {
  const a = ADAPTERS.find((x) => x.id === id)
  if (!a) throw new Error(`unknown agent ${id}`)
  return a
}

/** All sessions from all agents, newest first. Adapters that fail are reported, not fatal. */
export function discoverAll(only?: AgentId[]): { sessions: SessionRef[]; errors: string[] } {
  const sessions: SessionRef[] = []
  const errors: string[] = []
  for (const a of ADAPTERS) {
    if (only && !only.includes(a.id)) continue
    try {
      sessions.push(...a.discover())
    } catch (e: any) {
      errors.push(`${a.label}: ${e?.message ?? e}`)
    }
  }
  sessions.sort((x, y) => y.updated - x.updated)
  return { sessions, errors }
}
