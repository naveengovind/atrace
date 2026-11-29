#!/usr/bin/env bun
import { parseArgs } from "node:util"
import { existsSync } from "node:fs"
import { ADAPTERS, adapterFor, discoverAll } from "./adapters"
import type { AgentId, SessionRef } from "./core/session"
import { dumpText, specOut, toJson } from "./dump"
import { oneLine, tildify } from "./core/format"

const HELP = `atrace — trace waterfall for coding-agent sessions

usage:
  atrace                      browse sessions from every supported agent
  atrace <id-prefix|path>     open one session
  atrace -l [-f]              open the newest session (-f: follow it live)
  atrace --list               list sessions
  atrace --dump <id>          print the span tree as text      (--depth N)
  atrace --json <id>          print the span tree as JSON
  atrace --spec <id>          print the run as the UI shows it   (--json for the spec, --span <id> for one step, --hooks)
  atrace -a codex,claude …    limit to some agents
  atrace --transparent …      use the terminal's background and colors (or ATRACE_BG=transparent)
  atrace update               update to the latest version   (--check: only look)
  atrace --version            print the version

agents: ${ADAPTERS.map((a) => a.id).join(", ")}`

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    latest: { type: "boolean", short: "l" },
    follow: { type: "boolean", short: "f" },
    list: { type: "boolean" },
    dump: { type: "boolean" },
    spec: { type: "boolean" },
    span: { type: "string" },
    hooks: { type: "boolean" },
    json: { type: "boolean" },
    depth: { type: "string" },
    agent: { type: "string", short: "a" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
    transparent: { type: "boolean" },
    "solid-bg": { type: "boolean" }, // the default now; still accepted
    check: { type: "boolean" },
  },
})

if (values.version) {
  console.log((await import("./update")).versionString())
  process.exit(0)
}

if (positionals[0] === "update") {
  process.exit((await import("./update")).update({ check: !!values.check }))
}

if (values.help) {
  console.log(HELP)
  process.exit(0)
}

const only = values.agent ? (values.agent.split(",").map((s) => s.trim()) as AgentId[]) : undefined
const needList = values.list || values.latest || positionals.length > 0 || values.dump || values.json || values.spec

let refs: SessionRef[] = []
if (needList) {
  const { sessions, errors } = discoverAll(only)
  refs = sessions
  for (const e of errors) console.error(`warning: ${e}`)
}

if (values.list) {
  for (const r of refs) {
    const d = new Date(r.updated * 1000).toISOString().slice(0, 16).replace("T", " ")
    console.log(`${d}  ${r.agent.padEnd(11)} ${r.id.slice(0, 36).padEnd(36)}  ${oneLine(tildify(r.cwd), 28).padEnd(28)}  ${oneLine(r.title, 70)}`)
  }
  process.exit(0)
}

let target: SessionRef | undefined
if (values.latest) target = refs[0]
else if (positionals[0]) {
  const q = positionals[0]
  target = refs.find((r) => r.id === q) ?? refs.find((r) => r.id.startsWith(q)) ??
    refs.find((r) => typeof r.loc === "string" && (r.loc === q || (existsSync(q) && r.loc.endsWith(q.split("/").pop()!))))
  if (!target) {
    console.error(`session not found: ${q}`)
    process.exit(1)
  }
}

if (values.spec) {
  if (!target) {
    console.error("--spec needs a session (id prefix, path, or -l)")
    process.exit(1)
  }
  const h = adapterFor(target.agent).open(target)
  h.poll()
  console.log(specOut(h, { json: !!values.json, hooks: !!values.hooks, span: values.span }))
  process.exit(0)
}

if (values.dump || values.json) {
  if (!target) {
    console.error("--dump/--json need a session (id prefix, path, or -l)")
    process.exit(1)
  }
  const t0 = performance.now()
  const h = adapterFor(target.agent).open(target)
  h.poll()
  if (values.json) console.log(JSON.stringify(toJson(h.root), (k, v) => (k === "parent" ? undefined : v)))
  else console.log(dumpText(h, values.depth ? Number(values.depth) : 99))
  console.error(`# parsed in ${((performance.now() - t0) / 1000).toFixed(2)}s`)
  process.exit(0)
}

if ((values.transparent || process.env.ATRACE_BG === "transparent") && !values["solid-bg"]) (await import("./ui/theme")).useTransparentBackground()
const { runApp } = await import("./ui/app")
await runApp({ initial: target, follow: !!values.follow, only })
