/** Schema-less protobuf reader (enough for Cursor blobs and Antigravity steps). */
export interface PbField {
  f: number
  w: number
  v: number | Uint8Array
}

function varint(b: Uint8Array, i: number): [number, number] {
  let r = 0
  let mul = 1
  for (;;) {
    if (i >= b.length) throw new Error("truncated varint")
    const x = b[i++]!
    r += (x & 0x7f) * mul
    if (x < 0x80) return [r, i]
    mul *= 128
  }
}

export function pbParse(b: Uint8Array): PbField[] {
  const out: PbField[] = []
  let i = 0
  while (i < b.length) {
    const [k, j] = varint(b, i)
    i = j
    const f = Math.floor(k / 8), w = k & 7
    if (f === 0) throw new Error("field 0")
    if (w === 0) {
      const [v, n] = varint(b, i)
      out.push({ f, w, v })
      i = n
    } else if (w === 2) {
      const [len, n] = varint(b, i)
      if (n + len > b.length) throw new Error("truncated bytes")
      out.push({ f, w, v: b.subarray(n, n + len) })
      i = n + len
    } else if (w === 1) {
      out.push({ f, w, v: b.subarray(i, i + 8) })
      i += 8
    } else if (w === 5) {
      out.push({ f, w, v: b.subarray(i, i + 4) })
      i += 4
    } else throw new Error(`wire type ${w}`)
  }
  return out
}

export function pbTry(b: Uint8Array | undefined | null): PbField[] | null {
  if (!b) return null
  try {
    return pbParse(b)
  } catch {
    return null
  }
}

export const pbGet = (fs: PbField[] | null, n: number) => fs?.find((x) => x.f === n)?.v
export const pbAll = (fs: PbField[] | null, n: number) => (fs ?? []).filter((x) => x.f === n).map((x) => x.v)
export const pbBytes = (fs: PbField[] | null, n: number) => {
  const v = pbGet(fs, n)
  return v instanceof Uint8Array ? v : undefined
}
export const pbNum = (fs: PbField[] | null, n: number) => {
  const v = pbGet(fs, n)
  return typeof v === "number" ? v : undefined
}
const dec = new TextDecoder("utf-8", { fatal: false })
export const pbStr = (fs: PbField[] | null, n: number) => {
  const v = pbBytes(fs, n)
  return v ? dec.decode(v) : undefined
}
export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")

/** google.protobuf.Timestamp {1 seconds, 2 nanos} → epoch seconds */
export function pbTimestamp(b: Uint8Array | undefined): number | null {
  const fs = pbTry(b)
  if (!fs) return null
  const s = pbNum(fs, 1)
  if (!s) return null
  return s + (pbNum(fs, 2) ?? 0) / 1e9
}
