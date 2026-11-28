/**
 * Agents on other machines. Plugins can't read files there, but Orca can read an agent's conversation
 * (`orca agent read`): its newest messages and the names of the tools it ran. This turns that into a
 * span tree with the same builder every adapter uses, so the spec layer and every surface show it.
 */
import { TraceBuilder } from "../core/builder"
import type { SessionHandle, SessionMeta } from "../core/session"
import type { Span } from "../core/span"

export interface RemoteConversation {
  hostId: string
  hostName: string
  orcaSessionId: string
  agent: string
  title: string
  state?: string
  limited: boolean
  entries: { kind: string; role: string; text: string; tools?: { name: string }[] }[]
}

export function remoteHandle(id: string, c: RemoteConversation): SessionHandle {
  let data = c
  let root: Span = build(id, data)
  const handle: SessionHandle & { update(next: RemoteConversation): boolean; describe(): { agent: string; host: string } } = {
    ref: { agent: "remote" as any, id, title: c.title, cwd: "", updated: Date.now() / 1000, size: 0, loc: null },
    get root() {
      return root
    },
    meta(): SessionMeta {
      return {
        title: data.title || `${data.agent} on ${data.hostName}`,
        notes: [
          `Runs on ${data.hostName}: Orca shares ${data.limited ? "this agent's newest 100 messages" : "this agent's messages"} and the names of the tools it ran, but not tool inputs, outputs or timing`,
        ],
      }
    },
    poll: () => false,
    describe: () => ({ agent: data.agent, host: data.hostName }),
    lastWrite: () => (data.state === "working" ? Date.now() / 1000 : 0),
    update(next) {
      const changed = JSON.stringify(next.entries) !== JSON.stringify(data.entries) || next.state !== data.state
      data = next
      if (changed) root = build(id, data)
      return changed
    },
  }
  return handle
}

function build(id: string, c: RemoteConversation): Span {
  const b = new TraceBuilder(`session:${id}`, c.title || c.agent)
  let n = 0
  if (c.limited) b.note(null, "note", "Older messages aren't shown: Orca shares the newest 100.")
  for (const e of c.entries) {
    if (e.role === "user") b.prompt(null, e.text || "(prompt)", { forceNewTurn: true, id: `${id}:u${n++}` })
    else if (e.role === "assistant") {
      const llmId = `${id}:a${n++}`
      b.llm(llmId, null, { text: e.text || undefined, model: c.agent })
      for (const [i, t] of (e.tools ?? []).entries()) {
        const tid = `${llmId}:t${i}`
        b.toolCall(tid, null, t.name, {}, { llmId })
        b.toolResult(tid, null, { output: "" })
      }
    }
  }
  return b.root
}
