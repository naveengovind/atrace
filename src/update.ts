/**
 * `atrace update`: bring this install up to the latest commit on GitHub.
 * - installed with `bun install -g github:naveengovind/atrace`: reinstall at the newest commit
 *   (Bun can't move a git dependency to a new ref in place, so: remove, then add; on failure, put the old
 *   commit back);
 * - a git checkout (development, `bun link`): `git pull --ff-only` and `bun install`.
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { spawnSync } from "node:child_process"
import pkg from "../package.json" with { type: "json" }

const REPO = "naveengovind/atrace"
const PKG = pkg.name // @naveengovind/atrace
const root = dirname(import.meta.dir) // the package (or checkout) this code runs from

type Install = { kind: "global"; globalDir: string; commit: string | null } | { kind: "checkout"; dir: string; commit: string | null } | { kind: "other"; dir: string }

function run(cmd: string, args: string[], opts: { cwd?: string; quiet?: boolean } = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, encoding: "utf8", stdio: opts.quiet ? "pipe" : ["ignore", "inherit", "inherit"] })
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() }
}

export function installInfo(): Install {
  const marker = `${sep}install${sep}global${sep}node_modules${sep}`
  const i = root.indexOf(marker)
  if (i >= 0) {
    const globalDir = root.slice(0, i) + `${sep}install${sep}global`
    let commit: string | null = null
    try {
      commit = readFileSync(join(globalDir, "bun.lock"), "utf8").match(new RegExp(`${PKG}@github:${REPO}#([0-9a-f]{7,40})`))?.[1] ?? null
    } catch {}
    return { kind: "global", globalDir, commit }
  }
  if (existsSync(join(root, ".git"))) return { kind: "checkout", dir: root, commit: run("git", ["-C", root, "rev-parse", "--short", "HEAD"], { quiet: true }).out || null }
  return { kind: "other", dir: root }
}

/** "0.2.0 (dc37318)" */
export function versionString(): string {
  const info = installInfo()
  const commit = info.kind === "other" ? null : info.commit
  return commit ? `${pkg.version} (${commit.slice(0, 7)})` : pkg.version
}

function latestCommit(): string | null {
  const r = run("git", ["ls-remote", `https://github.com/${REPO}`, "refs/heads/main"], { quiet: true })
  return r.ok ? r.out.split(/\s+/)[0] || null : null
}

export function update(o: { check: boolean }): number {
  const info = installInfo()
  const bun = process.execPath // the Bun running atrace
  if (info.kind === "checkout") {
    console.log(`atrace runs from a git checkout (${info.dir}).`)
    if (o.check) {
      run("git", ["-C", info.dir, "fetch", "--quiet"], { quiet: true })
      const behind = run("git", ["-C", info.dir, "rev-list", "--count", "HEAD..@{u}"], { quiet: true }).out
      console.log(behind && behind !== "0" ? `${behind} new commit(s) upstream. Run atrace update to pull them.` : "Up to date.")
      return 0
    }
    if (!run("git", ["-C", info.dir, "pull", "--ff-only"]).ok) return console.error("git pull failed: commit or stash your changes first."), 1
    if (!run(bun, ["install"], { cwd: info.dir }).ok) return console.error("bun install failed."), 1
    console.log(`Updated to ${versionString()}.`)
    return 0
  }
  if (info.kind === "other") {
    console.log(`atrace is installed in ${info.dir}, not by bun install -g. Reinstall with:\n  bun install -g github:${REPO}`)
    return 1
  }
  const latest = latestCommit()
  if (!latest) return console.error(`Couldn't reach github.com/${REPO} to look for updates.`), 1
  const current = info.commit
  if (current && latest.startsWith(current)) return console.log(`Up to date (${current.slice(0, 7)}).`), 0
  if (o.check) return console.log(`Update available: ${current?.slice(0, 7) ?? "unknown"} → ${latest.slice(0, 7)}. Run atrace update to install it.`), 0
  console.log(`Updating atrace ${current?.slice(0, 7) ?? ""} → ${latest.slice(0, 7)}…`)
  run(bun, ["remove", "-g", PKG], { quiet: true })
  if (run(bun, ["add", "-g", `github:${REPO}#${latest}`]).ok) {
    console.log(`Updated to ${latest.slice(0, 7)}.`)
    return 0
  }
  console.error("The update failed; putting the previous version back.")
  if (current) run(bun, ["add", "-g", `github:${REPO}#${current}`])
  return 1
}
