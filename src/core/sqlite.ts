/**
 * Open another program's SQLite database without ever writing next to it, under Bun (bun:sqlite)
 * or Node (node:sqlite, e.g. inside an Orca plugin worker).
 *  - WAL file present and its -shm already exists → ordinary read-only open (sees live writes, creates nothing)
 *  - WAL file present but no -shm               → replay the WAL into an in-memory copy
 *  - no (or empty) WAL                           → immutable=1 URI (no locks, no -shm/-wal created)
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"

export interface Stmt {
  all(...params: any[]): any[]
  get(...params: any[]): any
}
export interface Db {
  query(sql: string): Stmt
  close(): void
}

const isBun = typeof (globalThis as any).Bun !== "undefined"
const req = createRequire(import.meta.url)

function size(p: string) {
  try {
    return statSync(p).size
  } catch {
    return -1
  }
}

function wrapNode(d: any): Db {
  const cache = new Map<string, any>()
  return {
    query(sql: string) {
      let st = cache.get(sql)
      if (!st) cache.set(sql, (st = d.prepare(sql)))
      return { all: (...p: any[]) => st.all(...p), get: (...p: any[]) => st.get(...p) ?? null }
    },
    close: () => d.close(),
  }
}

function openPlain(path: string): Db {
  if (isBun) {
    const { Database } = req("bun:sqlite")
    return new Database(path, { readonly: true })
  }
  const { DatabaseSync } = req("node:sqlite")
  return wrapNode(new DatabaseSync(path, { readOnly: true }))
}

function openImmutable(path: string): Db {
  if (isBun) {
    const { Database, constants } = req("bun:sqlite")
    return new Database(`file:${encodeURI(path)}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI)
  }
  const { DatabaseSync } = req("node:sqlite")
  const u = new URL("file://" + encodeURI(path))
  u.searchParams.set("immutable", "1")
  return wrapNode(new DatabaseSync(u, { readOnly: true }))
}

function openBytes(bytes: Buffer): Db {
  if (isBun) {
    const { Database } = req("bun:sqlite")
    return Database.deserialize(bytes, true)
  }
  const { DatabaseSync } = req("node:sqlite")
  const d = new DatabaseSync(":memory:")
  d.deserialize(new Uint8Array(bytes))
  return wrapNode(d)
}

export function openReadonly(path: string): Db {
  const walSize = size(path + "-wal")
  if (walSize > 0) {
    if (existsSync(path + "-shm")) return openPlain(path)
    return inMemoryWithWal(path)
  }
  return openImmutable(path)
}

/** Apply committed WAL frames onto a copy of the main file, then load it in memory. */
export function inMemoryWithWal(path: string): Db {
  let db = Buffer.from(readFileSync(path))
  let wal: Buffer
  try {
    wal = readFileSync(path + "-wal")
  } catch {
    wal = Buffer.alloc(0)
  }
  if (wal.length >= 32) {
    const psz = wal.readUInt32BE(8)
    const s1 = wal.readUInt32BE(16), s2 = wal.readUInt32BE(20)
    let off = 32
    let pending = new Map<number, Buffer>()
    const pages = new Map<number, Buffer>()
    let nPages = 0
    while (off + 24 + psz <= wal.length) {
      const pg = wal.readUInt32BE(off)
      const commit = wal.readUInt32BE(off + 4)
      if (wal.readUInt32BE(off + 8) !== s1 || wal.readUInt32BE(off + 12) !== s2) break
      pending.set(pg, wal.subarray(off + 24, off + 24 + psz))
      off += 24 + psz
      if (commit) {
        for (const [k, v] of pending) pages.set(k, v)
        pending = new Map()
        nPages = commit
      }
    }
    if (nPages) {
      const out = Buffer.alloc(nPages * psz)
      db.copy(out, 0, 0, Math.min(db.length, out.length))
      for (const [pg, data] of pages) if (pg <= nPages) data.copy(out, (pg - 1) * psz)
      db = out
    }
  }
  db[18] = 1 // clear the WAL-mode flag so the in-memory copy opens standalone
  db[19] = 1
  return openBytes(db)
}

/** zstd decompression under Bun or Node (node:zlib has it from Node 22.15 / 23.8). */
export function zstdDecompress(buf: Buffer): Buffer {
  if (isBun) return Buffer.from((globalThis as any).Bun.zstdDecompressSync(buf))
  return req("node:zlib").zstdDecompressSync(buf)
}
