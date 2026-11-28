// Orca plugin worker: answers the panel's requests from atrace's adapters (Node, inside Orca).
import * as svc from "./service"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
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

export default function activate(orca: Api): void {
  orca.panels.handle("sessions.list", guard(svc.listSessions))
  orca.panels.handle("trace.open", guard(svc.openTrace))
  orca.panels.handle("trace.children", guard(svc.children))
  orca.panels.handle("trace.detail", guard(svc.detail))
  orca.panels.handle("trace.image", guard(svc.image))
  orca.panels.handle("trace.reveal", guard(svc.reveal))
  orca.panels.handle("trace.poll", guard(svc.poll))
  orca.panels.handle("ui.state.get", guard(getState))
  orca.panels.handle("ui.state.set", guard(setState))
  // what Follow would see: the focused workspace's agents and whether atrace can read each session
  orca.panels.handle("follow.candidates", async () => {
    const r = await orca.host.call("agents.list", {})
    const known = new Set(svc.listSessions().sessions.map((s) => s.id))
    return JSON.parse(JSON.stringify((r?.agents ?? []).map((a: any) => ({ title: a.title, agent: a.agent, state: a.state, sessionId: a.sessionId ?? null, readable: !!a.sessionId && known.has(a.sessionId) }))))
  })
  orca.panels.handle("runtime.info", guard(() => ({ node: process.version, platform: process.platform })))
}
