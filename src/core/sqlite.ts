/**
 * Open another program's SQLite database without ever writing next to it.
 *  - WAL file present and its -shm already exists → ordinary read-only open (sees live writes, creates nothing)
 *  - WAL file present but no -shm               → replay the WAL into an in-memory copy
 *  - no (or empty) WAL                           → immutable=1 URI (no locks, no -shm/-wal created)
 */
import { Database, constants } from "bun:sqlite"
import { existsSync, readFileSync, statSync } from "node:fs"

function size(p: string) {
  try {
    return statSync(p).size
  } catch {
    return -1
  }
}

export function openReadonly(path: string): Database {
  const walSize = size(path + "-wal")
  if (walSize > 0) {
    if (existsSync(path + "-shm")) return new Database(path, { readonly: true })
    return inMemoryWithWal(path)
  }
  return new Database(`file:${encodeURI(path)}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI)
}

/** Apply committed WAL frames onto a copy of the main file, then load it in memory. */
export function inMemoryWithWal(path: string): Database {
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
  return Database.deserialize(db, true)
}
