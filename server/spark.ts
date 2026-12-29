import { gunzipSync } from 'node:zlib'

type Field = [number, number | Buffer]
/** Reads one level of a protobuf message, the format of spark's reports */
function* fields(b: Buffer): Generator<Field> {
  let at = 0
  const whole = () => {
    let n = 0
    let by = 1
    for (;;) {
      const x = b[at++]
      if (x === undefined) throw new Error('The report ends too early')
      n += (x & 127) * by
      if (x < 128) return n
      by *= 128
    }
  }
  while (at < b.length) {
    const key = whole()
    const f = Math.floor(key / 8)
    if (key % 8 === 0) yield [f, whole()]
    else if (key % 8 === 1) yield [f, b.readDoubleLE((at += 8) - 8)]
    else if (key % 8 === 5) yield [f, b.readFloatLE((at += 4) - 4)]
    else if (key % 8 === 2) {
      const n = whole()
      if (at + n > b.length) throw new Error('The report ends too early')
      yield [f, b.subarray(at, (at += n))]
    } else throw new Error('Not a spark report')
  }
}
const doubles = (v: number | Buffer) => (typeof v === 'number' ? v : Array.from({ length: v.length / 8 }, (_, i) => v.readDoubleLE(i * 8)).reduce((a, x) => a + x, 0))
function wholes(v: number | Buffer): number[] {
  if (typeof v === 'number') return [v]
  const out: number[] = []
  let n = 0
  let by = 1
  for (const x of v) {
    n += (x & 127) * by
    by *= 128
    if (x < 128) {
      out.push(n)
      n = 0
      by = 1
    }
  }
  return out
}
interface Node {
  is: string
  method: string
  time: number
  kids: number[]
}
const WAITING = /^(jdk\.internal\.misc\.Unsafe|sun\.misc\.Unsafe|java\.lang\.Thread|java\.util\.concurrent\.locks\.LockSupport)$/

const all = (b: number | Buffer | undefined, n: number) => (b instanceof Buffer ? [...fields(b)].filter(([f]) => f === n).map(([, v]) => v) : [])
const at = (b: number | Buffer | undefined, ...way: number[]) => way.reduce<number | Buffer | undefined>((x, n) => all(x, n)[0], b)

/** How full the memory is, in percent. Older versions of spark do not write it down */
function memoryOf(meta: number | Buffer | undefined): number | null {
  const memory = at(meta, 8, 1)
  const most = Number(at(memory, 1, 4))
  // What was left after the last clean-up is really in use. The rest is waiting to be cleaned
  const old = all(memory, 3).find((p) => /Old Gen/.test(String(at(p, 1))))
  const used = Number(at(old, 3, 1) ?? at(old, 2, 1) ?? at(memory, 1, 1))
  return most > 0 && used >= 0 ? Math.min(100, Math.round((used / most) * 100)) : null
}

/** How the main thread spent its time: the busy share, and the share of each mod within the busy time */
export function readReport(file: Buffer): { busy: number; mods: { id: string; percent: number }[]; memory: number | null } {
  const b = file[0] === 0x1f ? gunzipSync(file, { maxOutputLength: 512 * 1024 ** 2 }) : file
  const sources = new Map<string, string>()
  let main: Buffer | null = null
  let meta: Buffer | undefined
  for (const [f, v] of fields(b)) {
    if (typeof v === 'number') continue
    if (f === 1) meta = v
    else if (f === 3) {
      const [k, s] = [...fields(v)].map(([, x]) => String(x))
      if (k && s) sources.set(k, s)
    } else if (f === 2 && !main && [...fields(v)].some(([n, x]) => n === 1 && /^Server thread/.test(String(x)))) main = v
  }
  if (!main) throw new Error('The report has no server thread')
  const nodes: Node[] = []
  let top: number[] = []
  for (const [f, v] of fields(main)) {
    if (f === 5) top.push(...wholes(v))
    if (f !== 3 || typeof v === 'number') continue
    const n: Node = { is: '', method: '', time: 0, kids: [] }
    for (const [k, x] of fields(v)) {
      if (k === 3) n.is = String(x)
      else if (k === 4) n.method = String(x)
      else if (k === 8) n.time += doubles(x)
      else if (k === 9) n.kids.push(...wholes(x))
    }
    nodes.push(n)
  }
  if (!top.length) top = nodes.map((_, i) => i)
  let busy = 0
  const byMod = new Map<string, number>()
  // Time belongs to the closest mod above it, so vanilla code that a mod calls counts for the mod
  const walk = (list: number[], owner: string, depth: number): number => {
    let sum = 0
    for (const i of list) {
      const n = nodes[i]
      if (!n || depth > 2000) continue
      sum += n.time
      const from = sources.get(n.is)
      const mine = from && !/^(minecraft|java|forge|neoforge|fabricloader|fabric-.*|mixinextras|fml.*|paper)$/i.test(from) ? from : owner
      const own = n.time - walk(n.kids, mine, depth + 1)
      if (own <= 0) continue
      if (WAITING.test(n.is) && /park|sleep|yield/i.test(n.method)) continue
      busy += own
      byMod.set(mine, (byMod.get(mine) ?? 0) + own)
    }
    return sum
  }
  const total = walk(top, 'minecraft', 0)
  const mods = [...byMod].map(([id, t]) => ({ id, percent: Math.round((t / Math.max(busy, 1e-9)) * 100) })).filter((m) => m.percent > 0).sort((a, c) => c.percent - a.percent)
  return { memory: memoryOf(meta), busy: total ? Math.round((busy / total) * 100) : 0, mods: mods.slice(0, 8) }
}
