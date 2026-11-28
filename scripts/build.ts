/**
 * Release build: one standalone binary per platform (Bun and OpenTUI's native library inside, so no runtime
 * is needed), packed as dist/atrace-<os>-<arch>.tar.gz with checksums, plus the Homebrew formula.
 *
 *   bun install --os='*' --cpu='*'   # once: fetch OpenTUI's native package for every platform
 *   bun run build                     # this machine's binary only → dist/atrace
 *   bun run release                   # every platform + tarballs + checksums + Formula/atrace.rb
 */
import { $ } from "bun"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import pkg from "../package.json" with { type: "json" }
import { formula } from "./formula"

const ALL = [["darwin", "arm64"], ["darwin", "x64"], ["linux", "x64"], ["linux", "arm64"]] as const
const release = process.argv.includes("--release")
const targets = release ? ALL : ALL.filter(([os, arch]) => os === process.platform && arch === process.arch)
if (!targets.length) throw new Error(`no build target for ${process.platform}-${process.arch}`)

rmSync("dist", { recursive: true, force: true })
mkdirSync("dist", { recursive: true })
const sums: Record<string, string> = {}
for (const [os, arch] of targets) {
  const native = `node_modules/@opentui/core-${os}-${arch}`
  if (!existsSync(native)) throw new Error(`${native} is missing: run bun install --os='*' --cpu='*' first`)
  const dir = release ? `dist/${os}-${arch}` : "dist"
  // x64: Bun's baseline build runs on any x64 CPU (no AVX needed: older Intel Macs, Rosetta, small VMs)
  const target = arch === "x64" ? `bun-${os}-x64-baseline` : `bun-${os}-${arch}`
  await $`bun build src/cli.tsx --compile --minify --target=${target} --outfile ${dir}/atrace`.quiet()
  if (!release) break
  const tar = `atrace-${os}-${arch}.tar.gz`
  await $`tar -czf dist/${tar} -C ${dir} atrace`
  sums[tar] = new Bun.CryptoHasher("sha256").update(await Bun.file(`dist/${tar}`).arrayBuffer()).digest("hex")
  console.log(`${tar}  ${sums[tar]}`)
}
if (release) {
  await Bun.write("dist/checksums.txt", Object.entries(sums).map(([f, s]) => `${s}  ${f}`).join("\n") + "\n")
  mkdirSync("Formula", { recursive: true })
  await Bun.write("Formula/atrace.rb", formula(pkg.version, sums))
  console.log(`Formula/atrace.rb for v${pkg.version}`)
} else console.log(`dist/atrace (${process.platform}-${process.arch}, v${pkg.version})`)
