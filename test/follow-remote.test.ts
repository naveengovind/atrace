/** Follow's pieces: finding the focused pane in Orca's terminal layout, and showing a remote conversation. */
import { expect, test } from "bun:test"
import { activePane } from "../src/orca/focus"
import * as svc from "../src/orca/service"
import { checkDetail, checkRun } from "../src/view/validate"

test("the active tab's active pane, from a real layout shape (split tab included)", () => {
  const layout = {
    worktreeId: "repo::/w/kokanee",
    root: {
      type: "group", groupId: "g1", activeTabId: "t2",
      tabs: [
        { tabId: "t1", activeLeafId: "l1", panes: { type: "terminal", leafId: "l1", title: "Claude Code", active: true } },
        { tabId: "t2", activeLeafId: "l3", panes: { type: "split", children: [
          { type: "terminal", leafId: "l2", title: "zsh" },
          { type: "terminal", leafId: "l3", title: "Codex" },
        ] } },
      ],
    },
  }
  expect(activePane(layout)).toEqual({ tabId: "t2", leafId: "l3", paneKey: "t2:l3", title: "Codex" })
  expect(activePane({ root: { type: "group", activeTabId: "missing", tabs: [] } })).toBeNull()
})

test("a remote agent's conversation becomes a run every surface can show", () => {
  const id = "runtime:abc|s1"
  svc.setRemote(id, {
    hostId: "runtime:abc", hostName: "Dev box", orcaSessionId: "s1", agent: "claude", title: "Fix the flaky test", state: "done", limited: true,
    entries: [
      { kind: "message", role: "user", text: "fix the flaky test" },
      { kind: "message", role: "assistant", text: "", tools: [{ name: "Bash" }, { name: "Read" }] },
      { kind: "message", role: "assistant", text: "Fixed: the test raced the server start." },
    ],
  })
  const t = svc.openTrace({ agent: "remote" as any, id })
  expect(checkRun(t.run)).toEqual([])
  expect(t.run.agent.label).toBe("Claude Code on Dev box")
  expect(t.run.summary).toBe("2 model calls and 2 tool calls.")
  expect(t.run.notes[0]).toContain("Runs on Dev box")
  const turn = svc.children({ agent: "remote" as any, id, span: t.run.root.id }).rows.find((r) => r.kind === "turn")!
  const steps = svc.children({ agent: "remote" as any, id, span: turn.id }).rows
  expect(steps.map((r) => r.label)).toEqual(["Model call (claude)", "Bash", "Read", "Fixed: the test raced the server start."])
  const d = svc.detail({ agent: "remote" as any, id, span: turn.id }).spec
  expect(checkDetail(d)).toEqual([])
  expect(d.sections.map((s) => s.id)).toEqual(["prompt", "final", "meta"]) // no zero-time breakdown
  // an update with the same messages is not a change; a new message is
  expect(svc.setRemote(id, { hostId: "runtime:abc", hostName: "Dev box", orcaSessionId: "s1", agent: "claude", title: "Fix the flaky test", state: "done", limited: true, entries: [{ kind: "message", role: "user", text: "fix the flaky test" }, { kind: "message", role: "assistant", text: "", tools: [{ name: "Bash" }, { name: "Read" }] }, { kind: "message", role: "assistant", text: "Fixed: the test raced the server start." }] })).toBe(false)
})

test("locate finds a local transcript by session id, else the agent's newest in a folder", () => {
  const all = svc.listSessions().sessions
  const one = all.find((s) => s.agent === "claude" && s.cwd)!
  expect(svc.locate({ agent: "claude", sessionId: one.id })).toEqual({ agent: "claude", id: one.id, how: "session" })
  const byFolder = svc.locate({ agent: "claude", cwd: one.cwd })!
  expect(byFolder.how).toBe("folder")
  expect(all.find((s) => s.id === byFolder.id)!.cwd).toBe(one.cwd)
  expect(svc.locate({ agent: "hermes", cwd: one.cwd })).toBeNull() // an agent atrace can't read
})
