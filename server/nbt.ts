import { gunzipSync, inflateSync } from 'node:zlib'

export type Nbt = number | bigint | string | Nbt[] | Uint8Array | { [key: string]: Nbt }
export type NbtMap = { [key: string]: Nbt }

const LIMIT = 256 * 1024 * 1024

/** Reads Minecraft's binary data files, such as level.dat and player files. Writing them is left to the game.
 * rawLongs keeps lists of 8-byte numbers as they are in the file, which is much faster for land */
export function readNbt(file: Buffer, rawLongs = false): NbtMap {
  const b = file[0] === 0x1f ? gunzipSync(file, { maxOutputLength: LIMIT }) : file[0] === 0x78 ? inflateSync(file, { maxOutputLength: LIMIT }) : file
  let at = 0
  const take = (n: number) => {
    if (n < 0 || at + n > b.length) throw new Error('The data ends too early')
    at += n
    return at - n
  }
  const text = () => {
    const n = b.readUInt16BE(take(2))
    const from = take(n)
    return b.toString('utf8', from, from + n)
  }
  const value = (type: number, depth: number): Nbt => {
    if (depth > 512) throw new Error('The data is nested too deep')
    switch (type) {
      case 1: return b.readInt8(take(1))
      case 2: return b.readInt16BE(take(2))
      case 3: return b.readInt32BE(take(4))
      case 4: return b.readBigInt64BE(take(8))
      case 5: return b.readFloatBE(take(4))
      case 6: return b.readDoubleBE(take(8))
      case 7: {
        const n = b.readInt32BE(take(4))
        const from = take(n)
        return b.subarray(from, from + n)
      }
      case 8: return text()
      case 9: {
        const of = b.readInt8(take(1))
        const n = b.readInt32BE(take(4))
        return Array.from({ length: of === 0 ? 0 : Math.max(0, Math.min(n, b.length - at)) }, () => value(of, depth + 1))
      }
      case 10: {
        const map: NbtMap = {}
        for (;;) {
          const t = b.readInt8(take(1))
          if (t === 0) return map
          const key = text()
          Object.defineProperty(map, key, { value: value(t, depth + 1), enumerable: true, configurable: true, writable: true })
        }
      }
      case 11:
      case 12: {
        const n = b.readInt32BE(take(4))
        const size = type === 11 ? 4 : 8
        const from = take(n * size)
        if (rawLongs && type === 12) return b.subarray(from, from + n * size)
        return Array.from({ length: n }, (_, i) => (type === 11 ? b.readInt32BE(from + i * 4) : b.readBigInt64BE(from + i * 8)))
      }
      default: throw new Error('This is not Minecraft data')
    }
  }
  if (b.readInt8(take(1)) !== 10) throw new Error('This is not Minecraft data')
  text()
  return value(10, 0) as NbtMap
}

export const asMap = (v: Nbt | undefined): NbtMap => (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array) ? v : {})
export const asList = (v: Nbt | undefined): Nbt[] => (Array.isArray(v) ? v : [])
export const asText = (v: Nbt | undefined): string | null => (typeof v === 'string' ? v : null)
