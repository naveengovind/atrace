// Orca plugin worker: answers the panel's requests from atrace's adapters (Node, inside Orca).
import * as svc from "./service"
import { pickFollow } from "./panel/follow"
import type { RemoteConversation } from "./remote"
import { activePane, type Pane } from "./focus"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"

// The panel's last view (session, selection, mode) so it reopens where you left it.
const STATE_DIR = join(homedir(), ".config", "atrace")
const STATE = join(STATE_DIR, "orca-panel.json")
function getState() {
  try {
    return JSON.parse(readFileSync(STATE, "utf8"))
  } catch {
    return {}
  }
}
function setState(input: any) {
  const clean = {
    session: input?.session && typeof input.session.agent === "string" && typeof input.session.id === "string" ? { agent: input.session.agent, id: input.session.id } : null,
    selected: typeof input?.selected === "string" ? input.selected.slice(0, 500) : null,
    follow: !!input?.follow,
    detail: !!input?.detail,
  }
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(STATE, JSON.stringify(clean))
  return clean
}

type Api = {
  host: { call(method: string, params?: unknown): Promise<any> }
  panels: { handle(name: string, fn: (input: any) => unknown): unknown }
  log(message: string): void
}

function guard<T>(fn: (input: any) => T) {
  return async (input: any) => {
    try {
      // Orca requires plain JSON answers: drop undefined fields, turn NaN/Infinity into null
      return JSON.parse(JSON.stringify(fn(input ?? {}) ?? null))
    } catch (e: any) {
      throw Object.assign(new Error(e?.message ?? String(e)), { code: e?.code ?? "atrace_error" })
    }
  }
}

/** Orca's CLI ships inside every Orca install; the worker runs as you, so it can call it. */
const ORCA_BIN = process.env.ORCA_CLI_COMMAND || ["/Applications/Orca.app/Contents/Resources/bin/orca", "/usr/local/bin/orca", "/opt/homebrew/bin/orca", `${process.env.HOME}/.local/bin/orca`].find((p) => existsSync(p)) || "orca"
function orcaCli(args: string[], timeoutMs = 8000): Promise<any> {
  return new Promise((resolve, reject) =>
    execFile(ORCA_BIN, [...args, "--json"], { timeout: timeoutMs, maxBuffer: 16 << 20 }, (err, stdout) => {
      let d: any
      try {
        d = JSON.parse(stdout)
      } catch {
        return reject(err ?? new Error("orca CLI gave no JSON"))
      }
      if (!d.ok) return reject(Object.assign(new Error(d.error?.message ?? "orca CLI failed"), { code: d.error?.code }))
      resolve(d.result)
    }))
}

/** CLI flags that target the machine a workspace lives on (`runtime:<id>` = a paired Orca server). */
function hostArgs(hostId: string): string[] | null {
  if (hostId === "local") return []
  if (hostId.startsWith("runtime:")) return ["--environment", hostId.slice("runtime:".length)]
  return null // SSH hosts: the CLI can't address their panes; Follow falls back to the plugin API
}

const remoteId = (hostId: string, orcaSessionId: string) => `${hostId}|${orcaSessionId}`

/**
 * Which machine a workspace lives on: this one (its panes are in the local layout), a paired Orca server
 * (`runtime:<id>`, found in that server's worktree list), or "unreachable" (an SSH target: Orca's CLI
 * doesn't address those). Cached per workspace.
 */
const hostOf = new Map<string, string>()
async function hostFor(workspaceId: string): Promise<string> {
  const hit = hostOf.get(workspaceId)
  if (hit) return hit
  const path = workspaceId.split("::").pop()
  const local = await orcaCli(["terminal", "list", "--include-visual-layouts"]).catch(() => null)
  let found = (local?.visualLayouts ?? []).some((l: any) => l.worktreeId === workspaceId) ? "local" : ""
  if (!found) {
    const hosts = (await orcaCli(["host", "list"]).catch(() => null))?.hosts ?? []
    const envs = hosts.filter((h: any) => h.kind === "environment")
    const lists = await Promise.all(envs.map((h: any) => orcaCli(["worktree", "list", "--environment", h.id], 10000).then((r) => ({ h, ws: r?.worktrees ?? [] })).catch(() => ({ h, ws: [] }))))
    const m = lists.find(({ ws }) => ws.some((w: any) => w.id === workspaceId || (path && w.path === path && w.id.split("::")[0] === workspaceId.split("::")[0])))
    found = m ? `runtime:${m.h.id}` : ""
  }
  if (!found) {
    // not on a paired server: this machine if the path is here, else an SSH target
    found = path && existsSync(path) ? "local" : "unreachable"
  }
  hostOf.set(workspaceId, found)
  return found
}

let agentCache: { key: string; at: number; agents: any[] } | null = null
async function agentsOn(hostId: string): Promise<any[]> {
  const args = hostArgs(hostId)
  if (!args) return []
  if (agentCache && agentCache.key === hostId && Date.now() - agentCache.at < 2000) return agentCache.agents
  const r = await orcaCli(["agent", "list", ...args])
  agentCache = { key: hostId, at: Date.now(), agents: r?.agents ?? [] }
  return agentCache.agents
}

/** The pane you're focused on in a workspace, and the agent running in it (if any). */
async function focusedAgent(hostId: string, workspaceId: string, path: string | null): Promise<{ pane: Pane | null; agent: any | null }> {
  const args = hostArgs(hostId)
  if (!args) return { pane: null, agent: null }
  const r = await orcaCli(["terminal", "list", "--include-visual-layouts", ...args])
  const layout = (r?.visualLayouts ?? []).find((l: any) => l.worktreeId === workspaceId || (path && l.worktreePath === path))
  const pane = layout ? activePane(layout) : null
  if (!pane) return { pane: null, agent: null }
  const a = (await agentsOn(hostId)).find((x: any) => x.paneKey === pane.paneKey)
  return { pane, agent: a ? { agent: a.agent, title: a.title ?? pane.title, state: a.state, orcaSessionId: a.orcaSessionId, lastAssistantMessage: a.lastAssistantMessage ?? null } : null }
}

let hostNames: { at: number; names: Map<string, string> } | null = null
async function hostName(hostId: string): Promise<string> {
  if (!hostNames || Date.now() - hostNames.at > 60_000) {
    const r = await orcaCli(["host", "list"]).catch(() => null)
    const names = new Map<string, string>()
    for (const h of r?.hosts ?? []) names.set(h.kind === "environment" ? `runtime:${h.id}` : h.kind === "ssh" ? `ssh:${h.id}` : "local", h.name)
    hostNames = { at: Date.now(), names }
  }
  return hostNames.names.get(hostId) ?? hostId
}

/** A remote agent's conversation, through Orca's CLI (works for any paired Orca server). */
async function fetchRemote(id: string): Promise<RemoteConversation> {
  const [hostId, orcaSessionId] = id.split("|") as [string, string]
  const args = hostArgs(hostId)
  if (!args) throw Object.assign(new Error("Orca's CLI can't reach that machine"), { code: "unreachable" })
  const r = await orcaCli(["agent", "read", orcaSessionId, "--limit", "100", ...args], 20000)
  const listed = (await agentsOn(hostId).catch(() => [])).find((a: any) => a.orcaSessionId === orcaSessionId)
  return {
    hostId, hostName: await hostName(hostId), orcaSessionId,
    agent: r?.agent ?? listed?.agent ?? "agent", title: listed?.title ?? listed?.workspace ?? "",
    state: r?.state ?? listed?.state, limited: !!r?.limited, entries: r?.entries ?? [],
  }
}

export default function activate(orca: Api): void {
  // Follow polls every 2s; repeat the same problem in the log only once
  const logged = new Set<string>()
  const logOnce = (m: string) => {
    if (logged.has(m)) return
    logged.add(m)
    orca.log(m)
  }
  orca.panels.handle("sessions.list", guard(svc.listSessions))
  // remote runs: fetch the conversation through Orca first (always on open/poll, once otherwise)
  const withRemote = (fn: (input: any) => any, refresh = false) => async (input: any) => {
    if (input?.agent === "remote" && (refresh || !svc.hasRemote(input.id))) {
      const changed = svc.setRemote(input.id, await fetchRemote(input.id))
      if (fn === svc.poll) return guard(() => ({ ...svc.poll(input), changed }))(input)
    }
    return guard(fn)(input)
  }
  orca.panels.handle("trace.open", withRemote(svc.openTrace, true))
  orca.panels.handle("trace.children", withRemote(svc.children))
  orca.panels.handle("trace.detail", withRemote(svc.detail))
  orca.panels.handle("trace.image", withRemote(svc.image))
  orca.panels.handle("trace.reveal", withRemote(svc.reveal))
  orca.panels.handle("trace.poll", withRemote(svc.poll, true))
  orca.panels.handle("ui.state.get", guard(getState))
  orca.panels.handle("ui.state.set", guard(setState))
  // Follow: the agent in the tab you're focused on. Orca's plugin API names the focused workspace but not
  // its focused tab, so the worker asks Orca's own CLI (shipped with every Orca) for the active pane.
  orca.panels.handle("follow.resolve", async (input: any) => {
    const out = (o: any) => JSON.parse(JSON.stringify(o))
    // `workspaceId` lets a caller (or a test) resolve a workspace other than the focused one
    const ctx = input?.workspaceId ? { workspaceId: String(input.workspaceId), displayName: String(input.workspaceId).split("/").pop() } : await orca.host.call("workspace.readContext", {}).catch(() => null)
    if (!ctx?.workspaceId) return out({ note: "No workspace is focused in Orca." })
    const path: string | null = ctx.workspaceId.includes("::") ? ctx.workspaceId.split("::").pop()! : null
    const hostId = await hostFor(ctx.workspaceId)
    const base = { workspace: ctx.displayName ?? null, hostId }
    const focused = await focusedAgent(hostId, ctx.workspaceId, path).catch((e: any) => ({ error: String(e?.message ?? e) }))
    if ("error" in focused) logOnce(`follow: couldn't read the focused pane (${focused.error})`)
    let agent: any = "agent" in focused ? focused.agent : null
    if (!agent) {
      // no CLI answer, or the focused tab isn't an agent: the workspace's agents from the plugin API
      // agents.list defaults to the focused workspace; an explicit id only for a caller's override
      const listed = (await orca.host.call("agents.list", input?.workspaceId ? { workspaceId: ctx.workspaceId } : {}).catch(() => ({ agents: [] })))?.agents ?? []
      if ("pane" in focused && focused.pane) return out({ ...base, pane: focused.pane, note: listed.length ? undefined : `No agent is running in ${ctx.displayName}.` }) // a plain terminal tab: keep showing what's open
      const pick = pickFollow(listed.map((a: any) => ({ ...a, sessionId: a.sessionId ?? `t:${a.terminalId}` })), input?.pinned ?? null)
      if (!pick) return out({ ...base, note: `No agents are running in ${ctx.displayName ?? "the focused workspace"}. Start one there and this panel will switch to it.` })
      agent = { agent: pick.agent, title: pick.title, sessionId: String(pick.sessionId).startsWith("t:") ? null : pick.sessionId, state: pick.state }
    }
    const who = agent.title || agent.agent || "This agent"
    if (hostId === "local") {
      const paneKey: string | undefined = (focused as any).pane?.paneKey
      const sessionId = agent.sessionId ?? (paneKey ? input?.paneSessions?.[paneKey] : undefined) ?? null
      const found = svc.locate({ agent: agent.agent, sessionId, cwd: path, lastText: agent.lastAssistantMessage })
      if (!found) return out({ ...base, agent, note: `${who} hasn't written a transcript atrace can read yet.` })
      return out({ ...base, agent, session: { agent: found.agent, id: found.id }, how: found.how })
    }
    // another machine: plugins can't read its files, but Orca can read the agent's conversation for us
    if (!agent.orcaSessionId && "error" in focused && /no agent commands|incompatible/i.test(focused.error)) return out({ ...base, agent, note: `${who} runs on a machine whose Orca is too old to share agent transcripts. Updating Orca there makes it work.` })
    if (!agent.orcaSessionId) return out({ ...base, agent, note: hostId === "unreachable" ? `${who} runs over SSH, where Orca doesn't share agent transcripts with plugins or its CLI yet.` : `${who} runs on another machine and hasn't reported to Orca yet.` })
    return out({ ...base, agent, session: { agent: "remote", id: remoteId(hostId, agent.orcaSessionId) }, how: "remote" })
  })
  orca.panels.handle("runtime.info", guard(() => ({ node: process.version, platform: process.platform })))
}
