import { readFile, rename, utimes, writeFile } from 'node:fs/promises'
import { parentPort } from 'node:worker_threads'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { asList, asMap, asText, readNbt, type Nbt } from './nbt.ts'

/** One picture shows one region file: 32 by 32 chunks, with one dot for every 4 by 4 blocks */
export const SIZE = 128
const PER_CHUNK = 4
const STEP = 4

export interface Draw {
  file: string
  out: string
  /** The time of the region file, kept on the picture to see later whether it is out of date */
  at: number
  roof: boolean
}

/** The first match wins. Blocks of mods get a color when their names use the same words */
const COLORS: [RegExp, number][] = [
  [/water|kelp|seagrass|bubble/, 0x3d86b8], [/lava|magma/, 0xe0702a], [/snow|powder/, 0xeef3f6], [/ice/, 0xa9cdf0],
  [/red_sand|terracotta|brick/, 0xb0673c], [/soul|basalt|blackstone|obsidian|deepslate|coal/, 0x4a4244], [/sandstone|sand|end_stone|birch_planks/, 0xdfd2a0],
  [/cherry|pink/, 0xe7a6c4], [/spruce|dark_oak/, 0x35573a], [/leaves|vine|azalea|jungle|bamboo|cactus/, 0x3f7a3b], [/mycelium|warped|purp|amethyst/, 0x7a6a92],
  [/crimson|nether_wart|netherrack|nether/, 0x7d3230], [/podzol|dirt_path|rooted|mud|farmland|dirt|log|wood|planks/, 0x86623f],
  [/moss|grass|fern|clover|lily|flower|sapling|wheat|crop|carrot|potato/, 0x6fa24d], [/clay|andesite|gravel|stone|cobble|ore|tuff|concrete|granite|diorite|calcite/, 0x8b8f94],
  [/wool|quartz|bone|glass|iron|white/, 0xd6d8da], [/glow|torch|lamp|lantern|gold|hay/, 0xe5c65b],
]
const seen = new Map<string, number>()
function colorOf(name: string): number {
  let c = seen.get(name)
  if (c === undefined) {
    const short = name.replace(/^.*:/, '')
    c = COLORS.find(([r]) => r.test(short))?.[1] ?? 0x8f9a7a
    seen.set(name, c)
  }
  return c
}

/** Reads one number out of the packed lists that the game uses. Numbers never cross from one 8-byte group into the next */
function unpack(data: Buffer, bits: number, i: number): number {
  const per = Math.floor(64 / bits)
  return Number((data.readBigUInt64BE(Math.floor(i / per) * 8) >> BigInt((i % per) * bits)) & ((1n << BigInt(bits)) - 1n))
}
const raw = (v: Nbt | undefined): Buffer | null => (v instanceof Uint8Array ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : null)
const isAir = (name: string) => /^minecraft:(cave_|void_)?air$/.test(name)

/** In 26.4 a block without properties is only its name, which comes inside a map without a key */
const nameOf = (p: Nbt) => asText(p) ?? asText(asMap(p).Name ?? asMap(p).name ?? asMap(p).id ?? asMap(p)['']) ?? ''

function chunk(file: Buffer, i: number): Buffer | null {
  const where = file.readUInt32BE(i * 4)
  const from = (where >>> 8) * 4096
  if (!where || from + 5 > file.length) return null
  const n = file.readUInt32BE(from)
  const body = file.subarray(from + 5, from + 4 + n)
  const kind = file[from + 4]
  return kind === 2 ? inflateSync(body, { maxOutputLength: 64 * 1024 * 1024 }) : kind === 1 || kind === 3 ? body : null
}

export function draw(file: Buffer, roof: boolean): Buffer {
  const color = new Int32Array(SIZE * SIZE).fill(-1)
  const height = new Int32Array(SIZE * SIZE)
  for (let i = 0; i < 1024; i++) {
    try {
      const data = chunk(file, i)
      const root = data && readNbt(data, true)
      // Before 1.18 the land was stored in another way. Those chunks stay in one color
      if (!root || !Array.isArray(root.sections) || !/^(minecraft:)?full$/.test(asText(root.Status ?? root.status) ?? '')) continue
      const sections = new Map(root.sections.map((s) => {
        const states = asMap(asMap(s).block_states)
        const palette = asList(states.palette).map(nameOf)
        return [Number(asMap(s).Y), { palette, data: raw(states.data), bits: Math.max(4, Math.ceil(Math.log2(palette.length))) }] as const
      }))
      const block = (x: number, y: number, z: number) => {
        const s = sections.get(y >> 4)
        if (!s?.palette.length) return 'minecraft:air'
        return s.palette[s.data ? unpack(s.data, s.bits, ((y & 15) << 8) | (z << 4) | x) : 0] ?? 'minecraft:air'
      }
      const top = raw(asMap(root.Heightmaps).WORLD_SURFACE)
      if (!top) continue
      const bits = Math.floor(64 / Math.ceil(256 / (top.length / 8)))
      const floor = Number(root.yPos ?? -4) * 16
      for (let px = 0; px < PER_CHUNK * PER_CHUNK; px++) {
        const x = (px % PER_CHUNK) * STEP + 1
        const z = Math.floor(px / PER_CHUNK) * STEP + 1
        let y = floor + unpack(top, bits, z * 16 + x) - 1
        if (roof) {
          // The Nether has a ceiling, so this looks from inside the caves down to the ground
          y = Math.min(y, 100)
          while (y > floor && !isAir(block(x, y, z))) y--
          while (y > floor && isAir(block(x, y, z))) y--
        }
        const at = ((i >> 5) * PER_CHUNK + Math.floor(px / PER_CHUNK)) * SIZE + (i & 31) * PER_CHUNK + (px % PER_CHUNK)
        color[at] = colorOf(block(x, y, z))
        height[at] = y
      }
    } catch {
      // A chunk that is being written right now is drawn the next time
    }
  }
  const lines = Buffer.alloc((SIZE * 4 + 1) * SIZE)
  for (let i = 0; i < color.length; i++) {
    const c = color[i]!
    if (c < 0) continue
    // Slopes that face north are lighter, so hills can be seen
    const step = i >= SIZE && color[i - SIZE]! >= 0 ? height[i]! - height[i - SIZE]! : 0
    const light = 1 + Math.max(-0.22, Math.min(0.16, step * 0.05))
    const at = Math.floor(i / SIZE) * (SIZE * 4 + 1) + 1 + (i % SIZE) * 4
    for (const [k, shift] of [16, 8, 0].entries()) lines[at + k] = Math.min(255, Math.round(((c >> shift) & 255) * light))
    lines[at + 3] = 255
  }
  const part = (type: string, body: Buffer) => {
    const out = Buffer.alloc(body.length + 12)
    out.writeUInt32BE(body.length)
    out.write(type, 4, 'latin1')
    body.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(SIZE)
  head.writeUInt32BE(SIZE, 4)
  head.set([8, 6], 8)
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), part('IHDR', head), part('IDAT', deflateSync(lines)), part('IEND', Buffer.alloc(0))])
}

parentPort?.on('message', async (d: Draw) => {
  try {
    await writeFile(`${d.out}.part`, draw(await readFile(d.file), d.roof))
    await utimes(`${d.out}.part`, d.at / 1000, d.at / 1000)
    await rename(`${d.out}.part`, d.out)
    parentPort!.postMessage(true)
  } catch {
    parentPort!.postMessage(false)
  }
})
