import { expect, test } from "bun:test"
import { pickFollow } from "../src/orca/panel/follow"
import * as svc from "../src/orca/service"

const sessions = svc.listSessions().sessions
const claude = sessions.find((s) => s.agent === "claude")!
const codex = sessions.find((s) => s.agent === "codex")!

test("follows the working agent over a newer idle one, and the session resolves", () => {
  const agents = [
    { title: "idle", agent: "codex", state: "done", stateStartedAt: 2000, sessionId: codex.id, terminalId: "t1" },
    { title: "busy", agent: "claude", state: "working", stateStartedAt: 1000, sessionId: claude.id, terminalId: "t2" },
    { title: "starting", agent: "claude", state: "working", stateStartedAt: 3000, sessionId: null, terminalId: "t3" },
  ]
  const pick = pickFollow(agents, null)!
  expect(pick.title).toBe("busy")
  expect(sessions.find((s) => s.id === pick.sessionId)?.agent).toBe("claude")
})

test("most recently changed wins when nothing is working; a pin wins while present", () => {
  const agents = [
    { state: "done", stateStartedAt: 1000, sessionId: claude.id },
    { state: "waiting", stateStartedAt: 5000, sessionId: codex.id },
  ]
  expect(pickFollow(agents, null)!.sessionId).toBe(codex.id)
  expect(pickFollow(agents, claude.id)!.sessionId).toBe(claude.id)
  expect(pickFollow(agents, "gone")!.sessionId).toBe(codex.id)
})

test("no agents, or none with a session, picks nothing", () => {
  expect(pickFollow([], null)).toBeUndefined()
  expect(pickFollow([{ state: "working", stateStartedAt: 1, sessionId: null }], null)).toBeUndefined()
})
