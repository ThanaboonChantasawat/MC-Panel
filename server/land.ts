import { mkdir, open, readdir, readFile, rm, stat, statfs } from 'node:fs/promises'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { chunksIn, hasTwoSizes } from '../shared/area.ts'
import { hasPlugins, type Land, type LandJob, type LandRegion } from '../shared/types.ts'
import { levelName } from './backups.ts'
import type { Db, ServerRow } from './db.ts'
import { UserError } from './errors.ts'
import type { Draw } from './land-worker.ts'
import { asList, asMap, readNbt } from './nbt.ts'
import type { Online } from './online.ts'
import { messageOfLine, type Runner } from './runner.ts'
import { readSnbt } from './snbt.ts'

const GB = 1024 ** 3
/** Keep this much of the drive free */
const SPARE = 10 * GB
/** A rough size of one saved chunk, on the high side */
const CHUNK = 12 * 1024
/** A picture of land that keeps changing is drawn again after this long */
const REDRAW_MS = 60_000
const DIM = /^[a-z0-9_.-]+:[a-z0-9_.-]+$/
export const MIN_RADIUS = 100
export const MAX_RADIUS = 20_000

const KNOWN: [string, string, string[]][] = [
  ['minecraft:overworld', 'Overworld', ['region', 'dimensions/minecraft/overworld/region']],
  ['minecraft:the_nether', 'Nether', ['DIM-1/region', '../{level}_nether/DIM-1/region', 'dimensions/minecraft/the_nether/region']],
  ['minecraft:the_end', 'The End', ['DIM1/region', '../{level}_the_end/DIM1/region', 'dimensions/minecraft/the_end/region']],
]

export async function spawnOf(row: ServerRow): Promise<[number, number, number] | null> {
  try {
    const level = asMap(readNbt(await readFile(path.join(row.folder, await levelName(row.folder), 'level.dat'))).Data)
    const pos = asList(asMap(level.spawn).pos).length === 3 ? asList(asMap(level.spawn).pos) : [level.SpawnX, level.SpawnY, level.SpawnZ]
    return pos.every((n) => typeof n === 'number') ? (pos as [number, number, number]) : null
  } catch {
    return null
  }
}

/** The world border, or null when it is as wide as the game makes it. Since 26.1 each world keeps its own */
async function borderOf(base: string, dim: string): Promise<Land['border']> {
  try {
    const own = await readFile(path.join(base, 'dimensions', dim.replace(':', '/'), 'data/minecraft/world_border.dat')).catch(() => null)
    const b = own && asMap(readNbt(own).data)
    const old = !b && dim === 'minecraft:overworld' ? asMap(readNbt(await readFile(path.join(base, 'level.dat'))).Data) : null
    const [x, z, size] = (b ? [b.center_x, b.center_z, b.size] : [old?.BorderCenterX, old?.BorderCenterZ, old?.BorderSize]).map(Number) as [number, number, number]
    const radius = Math.ceil(size / 2)
    return Number.isFinite(x + z) && radius >= MIN_RADIUS && radius <= MAX_RADIUS ? { x: Math.round(x), z: Math.round(z), radius } : null
  } catch {
    return null
  }
}

/** Makes land ahead with Chunky, and knows which land exists. One for each server */
export class LandMaker {
  private row: ServerRow
  private runner: Runner
  private online: Online
  private db: Db
  private pictures: Pictures
  private heads = new Map<string, { at: number; saved: string; changed: number }>()
  private seen: { at: number; list: { name: string; x: number; z: number; dim: string }[] } = { at: 0, list: [] }
  private turnOff: () => void
  job: LandJob | null

  constructor(row: ServerRow, runner: Runner, online: Online, db: Db, pictures: Pictures, turnOff: () => void) {
    this.row = row
    this.runner = runner
    this.online = online
    this.db = db
    this.pictures = pictures
    this.turnOff = turnOff
    const job = JSON.parse(db.get(`land:${row.id}`) ?? 'null') as LandJob | null
    // Ones from before there were shapes were all square
    this.job = job && { ...job, shape: job.shape ?? 'square', order: job.order ?? 'region', radiusZ: job.radiusZ ?? job.radius }
    runner.on('line', (l) => l.kind === 'out' && l.text.includes('[Chunky]') && this.heard(messageOfLine(l.text) ?? ''))
  }

  /** Paper calls worlds by their folder names */
  private async named(dim: string): Promise<string> {
    if (this.row.type !== 'paper') return dim
    const level = path.basename(await levelName(this.row.folder))
    const name = { 'minecraft:overworld': level, 'minecraft:the_nether': `${level}_nether`, 'minecraft:the_end': `${level}_the_end` }[dim] ?? dim
    if (!/^[\w.:-]+$/.test(name)) throw new UserError('The world’s folder name has signs that Chunky cannot read.')
    return name
  }

  private set(change: Partial<LandJob>) {
    if (!this.job) return
    this.job = { ...this.job, ...change }
    this.db.set(`land:${this.row.id}`, JSON.stringify(this.job))
  }

  private heard(message: string) {
    if (!this.job || !message.startsWith('[Chunky]')) return
    const p = /Task running for (\S+?)\. Processed: \d+ chunks \(([\d.]+)%\), ETA: (\S+), Rate: ([\d.]+)/.exec(message)
    if (p) this.set({ percent: Math.floor(Number(p[2])), left: p[3]!, rate: Math.round(Number(p[4])) })
    // Only one area is made at a time, so it can only be this one
    if (/Task finished for \S+?\. /.test(message) && this.job.state === 'run') {
      this.set({ state: 'done', percent: 100, left: null, rate: null })
      if (this.job.off && !this.online.players.length) this.turnOff()
    }
  }

  private async freeBytes(): Promise<number | null> {
    const f = await statfs(this.row.folder).catch(() => null)
    return f && f.bavail * f.bsize
  }

  /** Chunky's own words are read from the start of the message, so chat cannot fake them */
  private async tell(command: string, good: RegExp): Promise<string> {
    const said = await this.runner.ask(`chunky ${command}`, (m) => (good.test(m) || /^Unknown or incomplete|^Incorrect argument|^\[Chunky\].*chunky confirm/.test(m) ? 'done' : null), { ms: 15_000 })
    const text = said?.at(-1) ?? ''
    if (/^Unknown or/.test(text)) throw new UserError('Chunky is not on this server. Add it under Mods first.', 409)
    if (!good.test(text) && !/chunky confirm/.test(text)) throw new UserError('Chunky did not answer. Look at the console, then try again.', 502)
    return text
  }

  async start(input: Pick<LandJob, 'dim' | 'x' | 'z' | 'radius' | 'radiusZ' | 'shape' | 'order' | 'calm' | 'off'>) {
    if (this.runner.status !== 'running') throw new UserError('Turn the server on first.', 409)
    if (this.job && this.job.state !== 'done') throw new UserError('Land is already being made. Cancel that first.', 409)
    if (!DIM.test(input.dim)) throw new UserError('Unknown world.')
    const free = await this.freeBytes()
    const need = chunksIn(input) * CHUNK
    if (free !== null && free - need < SPARE) throw new UserError(`This could need about ${Math.ceil(need / GB)} GB, and the drive has ${Math.floor(free / GB)} GB free. Choose a smaller area.`)
    await this.tell(`world ${await this.named(input.dim)}`, /^\[Chunky\] World changed/)
    await this.tell(`shape ${input.shape}`, /^\[Chunky\] Shape changed/)
    await this.tell(`center ${input.x} ${input.z}`, /^\[Chunky\] Center changed/)
    await this.tell(`radius ${input.radius}${hasTwoSizes(input.shape) ? ` ${input.radiusZ}` : ''}`, /^\[Chunky\] Radius changed/)
    await this.tell(`pattern ${input.order}`, /^\[Chunky\] Pattern changed/)
    await this.tell('quiet 5', /^\[Chunky\] Quiet interval/)
    this.job = { ...input, state: 'run', percent: 0, left: null, rate: null }
    this.set({})
    try {
      // An unfinished task from before asks for a yes. Starting over loses nothing, because saved chunks are skipped
      const said = await this.tell('start', /^\[Chunky\] Task (started|finished)/)
      if (/confirm/.test(said)) await this.tell('confirm', /^\[Chunky\] Task (started|finished)/)
    } catch (e) {
      this.clear()
      throw e
    }
    this.playersChanged()
  }

  pause() {
    if (this.job?.state !== 'run' && this.job?.state !== 'calm' && this.job?.state !== 'space') return
    if (this.job.state === 'run') this.runner.tell('chunky pause')
    this.set({ state: 'pause', left: null, rate: null })
  }
  async resume() {
    if (!this.job || this.job.state === 'done' || this.job.state === 'run') return
    if (this.runner.status !== 'running') throw new UserError('Turn the server on first.', 409)
    const free = await this.freeBytes()
    if (free !== null && free < SPARE) throw new UserError('The drive is nearly full. Make room first.', 409)
    this.set({ state: 'run' })
    if (this.job.calm && this.online.players.length) return this.set({ state: 'calm' })
    this.runner.tell('chunky continue')
  }
  async cancel() {
    if (this.job && this.job.state !== 'done' && this.runner.status === 'running') {
      await this.runner.ask('chunky cancel', (m) => (/^\[Chunky\]/.test(m) && !/Task running/.test(m) ? 'done' : null), { ms: 3000 })
      this.runner.tell('chunky confirm')
    }
    this.clear()
  }
  private clear() {
    this.job = null
    this.db.unset(`land:${this.row.id}`)
  }

  /** The server has come up. Chunky kept its place, but waits to be told */
  ready() {
    if (this.job?.state !== 'run' && this.job?.state !== 'calm') return
    this.set({ state: 'run' })
    setTimeout(() => this.job?.state === 'run' && (this.job.calm && this.online.players.length ? this.playersChanged() : this.runner.tell('chunky continue')), 3000).unref()
  }

  playersChanged() {
    if (!this.job?.calm || this.runner.status !== 'running') return
    if (this.online.players.length && this.job.state === 'run') {
      this.runner.tell('chunky pause')
      this.set({ state: 'calm', left: null, rate: null })
    } else if (!this.online.players.length && this.job.state === 'calm') {
      this.runner.tell('chunky continue')
      this.set({ state: 'run' })
    }
  }

  /** Every minute */
  async check() {
    if (this.job?.state !== 'run' || this.runner.status !== 'running') return
    const free = await this.freeBytes()
    if (free !== null && free < SPARE) {
      this.runner.tell('chunky pause')
      this.set({ state: 'space', left: null, rate: null })
    }
  }

  private async dims(): Promise<{ id: string; name: string; dir: string }[]> {
    const level = await levelName(this.row.folder)
    const base = path.join(this.row.folder, level)
    const there = async (d: string) => !!(await stat(d).catch(() => null))?.isDirectory()
    const out: { id: string; name: string; dir: string }[] = []
    for (const [id, name, places] of KNOWN) {
      const all = places.map((p) => path.join(base, p.replace('{level}', path.basename(level))))
      const found = await Promise.all(all.map(there))
      out.push({ id, name, dir: all[found.lastIndexOf(true)] ?? all[0]! })
    }
    for (const mod of await readdir(path.join(base, 'dimensions')).catch(() => [])) {
      if (mod === 'minecraft') continue
      for (const d of await readdir(path.join(base, 'dimensions', mod)).catch(() => [])) {
        const dir = path.join(base, 'dimensions', mod, d, 'region')
        if (DIM.test(`${mod}:${d}`) && (await there(dir))) out.push({ id: `${mod}:${d}`, name: d.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()), dir })
      }
    }
    return out
  }

  /** Which chunks a region file holds: the first 4096 bytes are a table with one entry for each */
  private async head(file: string, at: number): Promise<{ saved: string; changed: number }> {
    const old = this.heads.get(file)
    if (old?.at === at) return old
    const f = await open(file, 'r')
    try {
      const table = Buffer.alloc(4096)
      const { bytesRead } = await f.read(table, 0, 4096, 0)
      const bits = Buffer.alloc(128)
      if (bytesRead === 4096) for (let i = 0; i < 1024; i++) if (table.readUInt32BE(i * 4)) bits[i >> 3]! |= 1 << (i & 7)
      const now = { at, saved: bits.toString('base64'), changed: Date.now() }
      this.heads.set(file, now)
      return now
    } finally {
      await f.close()
    }
  }

  async look(dim: string, since: number, chunky: boolean | null): Promise<Land> {
    const now = Date.now()
    const dims = await this.dims()
    const here = dims.find((d) => d.id === dim) ?? dims[0]!
    const spawn = await spawnOf(this.row)
    const regions: LandRegion[] = []
    const old: { x: number; z: number; draw: Draw }[] = []
    for (const name of await readdir(here.dir).catch(() => [])) {
      const m = /^r\.(-?\d{1,6})\.(-?\d{1,6})\.mca$/.exec(name)
      const file = path.join(here.dir, name)
      const s = m && (await stat(file).catch(() => null))
      if (!s || s.size < 8192) continue
      const [x, z] = [Number(m[1]), Number(m[2])]
      const head = await this.head(file, s.mtimeMs).catch(() => null)
      if (!head) continue
      const out = this.pictures.file(this.row.id, here.id, x, z)
      const p = await stat(out).catch(() => null)
      if (!p || (Math.abs(p.mtimeMs - s.mtimeMs) > 2 && now - p.ctimeMs > REDRAW_MS)) old.push({ x, z, draw: { file, out, at: s.mtimeMs, roof: here.id === 'minecraft:the_nether' } })
      if (Math.max(head.changed, p?.ctimeMs ?? 0) >= since) regions.push({ x, z, saved: head.saved, picture: p ? Math.round(p.ctimeMs) : null })
    }
    const [cx, cz] = [(spawn?.[0] ?? 0) / 512, (spawn?.[2] ?? 0) / 512]
    old.sort((a, b) => Math.hypot(a.x - cx, a.z - cz) - Math.hypot(b.x - cx, b.z - cz))
    this.pictures.want(old.map((o) => o.draw))
    const free = await this.freeBytes()
    return {
      now, dims: dims.map(({ id, name }) => ({ id, name })), dim: here.id, regions, spawn: spawn && here.id === 'minecraft:overworld' ? [spawn[0], spawn[2]] : null,
      border: await borderOf(path.join(this.row.folder, await levelName(this.row.folder)), here.id),
      players: (await this.where()).filter((p) => p.dim === here.id), job: this.job, chunky, freeGb: free === null ? null : Math.floor(free / GB), drawing: old.length,
    }
  }

  private async where() {
    if (this.runner.status !== 'running') return []
    if (Date.now() - this.seen.at < 10_000) return this.seen.list
    this.seen.at = Date.now()
    const paper = hasPlugins(this.row.type) ? 'minecraft:' : ''
    const list: typeof this.seen.list = []
    for (const { name } of this.online.players.filter((p) => /^\.?\w{1,20}$/.test(p.name)).slice(0, 20)) {
      const get = async (key: string) => {
        const start = `${name} has the following entity data: `
        const said = await this.runner.ask(`${paper}data get entity ${name} ${key}`, (m) => (m.startsWith(start) || /^(No entity was found|Found no)/.test(m) ? 'done' : null), { ms: 2000 })
        return said?.at(-1)?.startsWith(start) ? readSnbt(said.at(-1)!.slice(start.length)) : null
      }
      const pos = asList((await get('Pos').catch(() => null)) ?? undefined)
      const dim = await get('Dimension').catch(() => null)
      if (pos.length === 3) list.push({ name, x: Number(pos[0]), z: Number(pos[2]), dim: String(dim) })
    }
    this.seen.list = list
    return list
  }
}

/** Draws land in the background, one region at a time, and keeps the pictures */
export class Pictures {
  private dir: string
  private worker: Worker | null = null
  private queue: Draw[] = []
  private busy: Draw | null = null
  private idle: NodeJS.Timeout | undefined

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'land')
  }

  file(server: string, dim: string, x: number, z: number) {
    return path.join(this.dir, server, dim.replace(':', '.'), `${x}.${z}.png`)
  }
  async read(server: string, dim: string, x: number, z: number): Promise<Buffer> {
    if (!DIM.test(dim)) throw new UserError('Unknown world.')
    return readFile(this.file(server, dim, x, z)).catch(() => {
      throw new UserError('There is no picture yet.', 404)
    })
  }
  forget(server: string) {
    return rm(path.join(this.dir, server), { recursive: true, force: true }).catch(() => {})
  }

  /** Replaces the waiting list with what the page needs now */
  want(list: Draw[]) {
    this.queue = list.filter((d) => d.out !== this.busy?.out)
    void this.next()
  }

  private async next() {
    if (this.busy || !this.queue.length) return
    const d = (this.busy = this.queue.shift()!)
    clearTimeout(this.idle)
    try {
      await mkdir(path.dirname(d.out), { recursive: true })
      const w = (this.worker ??= new Worker(new URL('./land-worker.ts', import.meta.url)))
      w.unref()
      await new Promise<void>((done) => {
        const end = () => {
          w.off('message', end)
          w.off('error', broken)
          done()
        }
        const broken = () => {
          this.worker = null
          end()
        }
        w.once('message', end)
        w.once('error', broken)
        w.postMessage(d)
      })
    } finally {
      this.busy = null
    }
    if (this.queue.length) return void this.next()
    this.idle = setTimeout(() => this.close(), 60_000)
    this.idle.unref()
  }

  close() {
    clearTimeout(this.idle)
    this.queue = []
    void this.worker?.terminate()
    this.worker = null
  }
}
