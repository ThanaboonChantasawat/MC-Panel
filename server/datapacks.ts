import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { hasPlugins, type DatapackInfo, type LooseDatapack } from '../shared/types.ts'
import { ASIDE, levelName, move } from './backups.ts'
import type { Db, ServerRow } from './db.ts'
import { messageOf, UserError } from './errors.ts'
import type { Runner } from './runner.ts'
import { saveUpload } from './uploads.ts'
import { filesUnder, listZip, readZipTexts, unzip } from './zip.ts'

const MAX_BYTES = 512 * 1024 ** 2
/** Folders that a reload really reads again. Everything else, such as enchantments, is only read when the server starts */
const LIVE = /^(functions?|recipes?|advancements?|loot_tables?|predicates?|item_modifiers?|structures?|tags)$/
const NAME = /^[^."\\/:*?<>|\x00-\x1f][^"\\/:*?<>|\x00-\x1f]{0,123}$/
const LOOSE = /^data[-_ ]?packs?$/i
/** Mods read packs from folders of their own in here, so those are left alone */
const NOT_LOOSE = /^(\.|_|(config|defaultconfigs|kubejs|mods|plugins|libraries|versions|logs)$)/i
/** Paper keeps an empty pack of its own here */
const OWN = 'bukkit'

interface Facts {
  description: string
  /** Lowest and highest format it says it works with */
  formats: [number, number] | null
  live: boolean
  world: boolean
  spaces: string[]
}
interface State {
  /** Top of the list first. That one is loaded last, so it wins */
  order: string[]
  /** Turned off while the server was on. The file is moved once the server is off, because the game holds it open */
  off: string[]
  /** Changed while on, and only used after a restart */
  wait: string[]
}

const plain = (v: unknown): string =>
  typeof v === 'string' ? v : Array.isArray(v) ? v.map(plain).join('') : v && typeof v === 'object' ? plain((v as { text?: unknown }).text ?? (v as { fallback?: unknown }).fallback ?? '') + plain((v as { extra?: unknown }).extra ?? '') : ''
const major = (v: unknown): number | null => (typeof v === 'number' ? v : Array.isArray(v) && typeof v[0] === 'number' ? v[0] : null)

function formatsOf(pack: Record<string, unknown>): [number, number] | null {
  const [min, max] = [major(pack.min_format), major(pack.max_format)]
  if (min !== null && max !== null) return [min, max]
  const s = pack.supported_formats as number | number[] | { min_inclusive: number; max_inclusive: number } | undefined
  if (typeof s === 'number') return [s, s]
  if (Array.isArray(s) && s.length === 2) return [s[0]!, s[1]!]
  if (s && !Array.isArray(s) && typeof s.min_inclusive === 'number') return [s.min_inclusive, s.max_inclusive]
  return typeof pack.pack_format === 'number' ? [pack.pack_format, pack.pack_format] : null
}

/** names: every file of the pack, from its own top folder */
function inspect(names: string[], meta: string): Facts {
  const parts = names.map((n) => /^(?:[^/]+\/)?data\/([^/]+)\/([^/]+)\//.exec(n)).filter((m) => m !== null)
  let pack: Record<string, unknown> = {}
  try {
    pack = JSON.parse(meta.replace(/^\uFEFF/, '')).pack ?? {}
  } catch {}
  const kinds = [...new Set(parts.map((m) => m[2]!))]
  return {
    description: plain(pack.description).replace(/§./g, '').replace(/\s+/g, ' ').trim().slice(0, 200),
    formats: formatsOf(pack),
    live: kinds.every((k) => LIVE.test(k)),
    world: kinds.some((k) => k === 'worldgen' || k === 'dimension' || k === 'dimension_type'),
    spaces: [...new Set(parts.map((m) => m[1]!))].filter((s) => s !== 'minecraft'),
  }
}

/** Finds the datapack in a zip. Gives the folder it is in, which is empty when the zip was made well */
async function lookInZip(file: string): Promise<{ root: string; facts: Facts }> {
  const names = await listZip(file).then(
    (l) => l.map((i) => i.name),
    () => {
      throw new UserError('This file is damaged or is not a real .zip. Download it again.')
    },
  )
  if (names.some((n) => /^(META-INF\/(neoforge\.)?mods\.toml|fabric\.mod\.json|plugin\.yml|paper-plugin\.yml)$/.test(n))) throw new UserError('This is a mod or plugin, not a datapack. Add it under Mods as a .jar.')
  const metas = names.filter((n) => /^([^/]+\/){0,2}pack\.mcmeta$/.test(n)).sort((a, b) => a.split('/').length - b.split('/').length)
  const root = metas[0]?.slice(0, -'pack.mcmeta'.length)
  if (root === undefined) throw new UserError('This is not a datapack. It has no pack.mcmeta file.')
  if (root && metas.filter((m) => m.split('/').length === metas[0]!.split('/').length).length > 1) throw new UserError('This zip holds more than one pack. Unpack it, then drop the packs one by one.')
  const own = names.filter((n) => n.startsWith(root)).map((n) => n.slice(root.length))
  if (!own.some((n) => /^([^/]+\/)?data\//.test(n))) throw new UserError(own.some((n) => n.startsWith('assets/')) ? 'This is a resource pack. Players put it in their own game, and the server does not need it.' : 'This datapack is empty.')
  return { root, facts: inspect(own, (await readZipTexts(file, [`${root}pack.mcmeta`])).get(`${root}pack.mcmeta`) ?? '') }
}

/** The datapack format of the installed Minecraft, as written in the game's own jar */
export async function formatOfServer(row: ServerRow): Promise<number | null> {
  const lib = 'libraries/net/minecraft/server'
  const inner = (await readdir(path.join(row.folder, lib), { recursive: true }).catch(() => [])).filter((f) => f.endsWith('.jar')).map((f) => path.join(lib, f))
  for (const jar of [...(row.jar.endsWith('.jar') ? [row.jar] : []), 'server.jar', ...inner]) {
    const text = (await readZipTexts(path.join(row.folder, jar), ['version.json']).catch(() => null))?.get('version.json')
    const v = text && (JSON.parse(text).pack_version as { data?: number; data_major?: number } | undefined)
    if (v && (v.data_major ?? v.data)) return (v.data_major ?? v.data)!
  }
  return null
}

export class Datapacks {
  private db: Db
  private facts = new Map<string, { stamp: number; facts: Facts }>()
  private formats = new Map<string, number | null>()

  constructor(db: Db) {
    this.db = db
  }

  private state(id: string): State {
    return { order: [], off: [], wait: [], ...JSON.parse(this.db.get(`packs:${id}`) ?? '{}') }
  }
  private keep(id: string, state: State) {
    this.db.set(`packs:${id}`, JSON.stringify(state))
  }
  private async dirs(row: ServerRow): Promise<[on: string, off: string]> {
    const world = path.join(row.folder, await levelName(row.folder))
    return [path.join(world, 'datapacks'), path.join(world, 'datapacks-off')]
  }

  private async files(dir: string): Promise<string[]> {
    const all = await readdir(dir, { withFileTypes: true }).catch(() => [])
    return all.filter((e) => (e.isFile() ? /\.zip$/i.test(e.name) : e.isDirectory() && e.name !== OWN && existsSync(path.join(dir, e.name, 'pack.mcmeta')))).map((e) => e.name)
  }

  private async look(full: string): Promise<Facts> {
    const { mtimeMs } = await stat(full)
    const hit = this.facts.get(full)
    if (hit?.stamp === mtimeMs) return hit.facts
    const facts = await (/\.zip$/i.test(full)
      ? lookInZip(full).then((l) => l.facts)
      : filesUnder(full, '', true).then(async (l) => inspect(l.map((f) => f.name.replace(/^\//, '')), await readFile(path.join(full, 'pack.mcmeta'), 'utf8')))
    ).catch(() => ({ description: 'This pack could not be read', formats: null, live: false, world: false, spaces: [] }))
    this.facts.set(full, { stamp: mtimeMs, facts })
    return facts
  }

  async list(row: ServerRow): Promise<DatapackInfo[]> {
    const [on, off] = await this.dirs(row)
    const state = this.state(row.id)
    if (!this.formats.has(row.id)) this.formats.set(row.id, await formatOfServer(row).catch(() => null))
    const ours = this.formats.get(row.id)
    const one = async (dir: string, file: string): Promise<DatapackInfo> => {
      const f = await this.look(path.join(dir, file))
      const fits = !f.formats || !ours ? null : ours >= f.formats[0] && ours <= f.formats[1]
      return { file, name: file.replace(/\.zip$/i, ''), description: f.description, on: dir === on && !state.off.includes(file), when: f.live ? 'now' : 'restart', world: f.world, fits, waits: state.wait.includes(file) }
    }
    const list = await Promise.all([...(await this.files(on)).map((f) => one(on, f)), ...(await this.files(off)).map((f) => one(off, f))])
    // Ones the panel has not placed yet are loaded last by the game, so they go on top
    const place = (f: string) => state.order.indexOf(f)
    return list.sort((a, b) => Number(b.on) - Number(a.on) || place(a.file) - place(b.file) || a.name.localeCompare(b.name))
  }

  async find(row: ServerRow, file: string): Promise<DatapackInfo> {
    const pack = (await this.list(row)).find((p) => p.file === file)
    if (!pack) throw new UserError('That datapack is no longer there. Reload the page.', 404)
    return pack
  }

  /** Packs that came with the server files but are not in the world. Modpack makers often leave them in a folder beside mods */
  async loose(row: ServerRow): Promise<LooseDatapack[]> {
    return (await this.findLoose(row)).map(({ file, from, problem }) => ({ file, from, problem }))
  }

  private async findLoose(row: ServerRow): Promise<(LooseDatapack & { full: string; root: string })[]> {
    const level = (await levelName(row.folder)).toLowerCase()
    const inside = async (rel: string) => (await readdir(path.join(row.folder, rel), { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() || e.isFile())
    const places: string[] = []
    for (const e of await inside('')) {
      if (!e.isDirectory() || NOT_LOOSE.test(e.name) || e.name.toLowerCase() === level) continue
      if (LOOSE.test(e.name)) places.push(e.name)
      // Another world keeps its own packs
      else if (!existsSync(path.join(row.folder, e.name, 'level.dat'))) for (const d of await inside(e.name)) if (d.isDirectory() && LOOSE.test(d.name) && `${e.name}/${d.name}`.toLowerCase() !== level) places.push(`${e.name}/${d.name}`)
    }
    const have = new Set((await this.list(row)).map((p) => p.name.toLowerCase()))
    const found: (LooseDatapack & { full: string; root: string })[] = []
    const walk = async (from: string, depth: number) => {
      for (const e of await inside(from)) {
        const full = path.join(row.folder, from, e.name)
        const open = e.isDirectory() && existsSync(path.join(full, 'pack.mcmeta'))
        if (e.isDirectory() && !open) {
          if (depth < 2) await walk(`${from}/${e.name}`, depth + 1)
          continue
        }
        const name = e.name.replace(/\.zip$/i, '').toLowerCase()
        if ((!open && !/\.zip$/i.test(e.name)) || have.has(name)) continue
        have.add(name)
        const look = open ? { root: '', problem: null } : await lookInZip(full).then((l) => ({ root: l.root, problem: null }), (x) => ({ root: '', problem: messageOf(x) }))
        found.push({ file: e.name, from, full, ...look, ...(!NAME.test(e.name) && { problem: 'Its name has signs that cannot be used. Rename it.' }) })
      }
    }
    for (const p of places) await walk(p, 0)
    return found
  }

  /** Puts those packs in the world. Call it only while the server is off */
  async addLoose(row: ServerRow): Promise<string[]> {
    const [on] = await this.dirs(row)
    const added: string[] = []
    for (const l of await this.findLoose(row)) {
      if (l.problem) continue
      const file = l.root ? l.file.replace(/\.zip$/i, '') : l.file
      // Packed one folder too deep, so the game would not see it
      if (l.root) await unzip(l.full, path.join(on, file), { rename: (n) => (n.startsWith(l.root) ? n.slice(l.root.length) || null : null) })
      else await move(l.full, path.join(on, file))
      added.push(file)
    }
    if (added.length) {
      const state = this.state(row.id)
      // The game loads them by name, so the last name wins, and the winner is at the top here
      state.order = [...[...added].sort().reverse(), ...state.order.filter((f) => !added.includes(f))]
      this.keep(row.id, state)
    }
    return added
  }

  /** Takes in a file and says what it is, before anything in the world is changed */
  async receive(row: ServerRow, name: string, body: Readable) {
    if (!/^[^"\\/:*?<>|\x00-\x1f]{1,120}\.zip$/i.test(name) || name.startsWith('.')) throw new UserError(/\.jar$/i.test(name) ? 'This is a mod or plugin. Add it under Mods.' : 'Only .zip datapacks can be added here.')
    if ((await this.list(row)).some((p) => [name, name.replace(/\.zip$/i, '')].some((n) => n.toLowerCase() === p.file.toLowerCase()))) throw new UserError(`${name} is already here.`, 409)
    const temp = path.join(row.folder, `.${randomUUID()}.part`)
    try {
      await saveUpload(body, temp, MAX_BYTES)
      return { name, temp, ...(await lookInZip(temp)) }
    } catch (e) {
      await rm(temp, { force: true })
      throw e
    }
  }

  /** Puts a received pack in the world. Gives a sentence for the owner */
  async add(row: ServerRow, got: Awaited<ReturnType<Datapacks['receive']>>, runner: Runner): Promise<string> {
    const [on] = await this.dirs(row)
    await mkdir(on, { recursive: true })
    let file = got.name
    if (got.root) {
      // Packed one folder too deep, so the game would not see it. A folder works just as well as a zip
      file = got.name.replace(/\.zip$/i, '')
      await unzip(got.temp, path.join(on, file), { rename: (n) => (n.startsWith(got.root) ? n.slice(got.root.length) || null : null) })
      await rm(got.temp, { force: true })
    } else await rename(got.temp, path.join(on, file))
    const state = this.state(row.id)
    state.order = [file, ...state.order.filter((f) => f !== file)]
    const { fits } = await this.find(row, file)
    const old = fits === false ? ' It was made for another Minecraft version, so parts of it may not work.' : ''
    if (runner.status !== 'running' || !got.facts.live) {
      if (runner.alive) state.wait.push(file)
      this.keep(row.id, state)
      return `Added. It is used ${runner.alive ? 'after a restart' : 'the next time the server starts'}.${old}`
    }
    this.keep(row.id, state)
    return (await this.reload(row, runner, file)) + old
  }

  async set(row: ServerRow, file: string, want: boolean, runner: Runner): Promise<string> {
    const pack = await this.find(row, file)
    if (pack.on === want) return ''
    const [on, off] = await this.dirs(row)
    const state = this.state(row.id)
    state.wait = state.wait.filter((f) => f !== file)
    const live = runner.status === 'running' && pack.when === 'now'
    if (want) {
      if (state.off.includes(file)) state.off = state.off.filter((f) => f !== file)
      else await this.shift(path.join(off, file), path.join(on, file))
    } else if (runner.alive) state.off.push(file)
    else await this.shift(path.join(on, file), path.join(off, file))
    if (runner.alive && !live) state.wait.push(file)
    this.keep(row.id, state)
    if (live && want) return this.reload(row, runner, file)
    if (live) await this.command(runner, `datapack disable "file/${file}"`)
    return live ? 'Turned off.' : runner.alive ? 'Saved. It is used after a restart.' : ''
  }

  /** Deletes the file. The backup made before the first change after playing may still hold it. Call it only while the server is off */
  async remove(row: ServerRow, file: string): Promise<void> {
    // One that was turned off while the server was on is still in the folder of the ones that are on
    await this.settle(row)
    const pack = await this.find(row, file)
    const [on, off] = await this.dirs(row)
    // Moved first, so a folder that is in use stays whole. What is left here by mistake is cleared when the panel starts
    const gone = path.join(row.folder, ASIDE, `.new-${randomUUID()}`)
    const full = path.join(pack.on ? on : off, file)
    await move(full, gone)
    await rm(gone, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    this.facts.delete(full)
    const state = this.state(row.id)
    this.keep(row.id, { ...state, order: state.order.filter((f) => f !== file) })
  }

  private async shift(from: string, to: string) {
    if (existsSync(to)) throw new UserError('There is already a datapack with that name in the other place. Move one of them away first.', 409)
    await mkdir(path.dirname(to), { recursive: true })
    await move(from, to)
  }

  async order(row: ServerRow, order: string[], runner: Runner) {
    const known = (await this.list(row)).map((p) => p.file)
    const state = this.state(row.id)
    state.order = [...new Set([...order.filter((f) => known.includes(f)), ...known])]
    this.keep(row.id, state)
    if (runner.status === 'running') await this.sync(row, runner)
  }

  /** Moves the files of packs that were turned off while the server was on. Call it only while the server is off */
  async settle(row: ServerRow): Promise<void> {
    const state = this.state(row.id)
    if (!state.off.length && !state.wait.length) return
    const [on, off] = await this.dirs(row)
    for (const f of state.off) if (existsSync(path.join(on, f)) && !existsSync(path.join(off, f))) await this.shift(path.join(on, f), path.join(off, f))
    this.keep(row.id, { ...state, off: [], wait: [] })
  }

  private command(runner: Runner, command: string) {
    return runner.ask(command, (m) => (/^(Loaded \d+ advancements|Pack .* is (already|not) enabled|Unknown data pack|Reload failed)/.test(m) ? 'done' : /^(Enabling|Disabling) data pack/.test(m) ? 'more' : null), { ms: 120_000, needEnd: false })
  }

  /** Makes the running game use the same packs in the same order as the list here */
  async sync(row: ServerRow, runner: Runner): Promise<void> {
    if (this.db.get(`packs:${row.id}`) === null) return
    const said = await runner.ask('datapack list enabled', (m) => (/^There (are|is) .*data pack/.test(m) ? 'done' : null), { ms: 10_000 })
    if (!said) return
    const now = [...said[0]!.matchAll(/\[file\/(.+?) \([^()]*\)\]/g)].map((m) => m[1]!).filter((f) => f !== OWN)
    const want = (await this.list(row)).filter((p) => p.on && !p.waits).map((p) => p.file).reverse()
    const mine = now.filter((f) => want.includes(f))
    const from = want.findIndex((f, i) => f !== mine[i])
    if (from < 0) return
    // Each command loads everything again, so only the ones that are out of place are touched
    for (const f of want.slice(from)) {
      if (now.includes(f)) await this.command(runner, `datapack disable "file/${f}"`)
      await this.command(runner, `datapack enable "file/${f}" last`)
    }
  }

  /** Reads all packs again and looks at what the game says about the new one */
  private async reload(row: ServerRow, runner: Runner, file: string): Promise<string> {
    let refused = false
    const [on] = await this.dirs(row)
    const { spaces } = await this.look(path.join(on, file))
    const broken: string[] = []
    // The plain command restarts plugins on Paper, and the long name does not exist on Forge
    const done = await runner.ask(
      hasPlugins(row.type) ? 'minecraft:reload' : 'reload',
      (m) => {
        if (/^Reload failed/.test(m)) return (refused = true), 'done'
        if (/^Loaded \d+ advancements/.test(m)) return 'done'
        if (/^(Couldn't|Could not|Failed to|Parsing error|Errors? )/.test(m) && (m.includes(`file/${file}`) || spaces.some((s) => m.includes(`${s}:`)))) broken.push(m.slice(0, 160))
        return null
      },
      { ms: 120_000, hide: false },
    )
    if (refused) {
      await this.set(row, file, false, runner)
      throw new UserError(`The game refused ${file}, so it was turned off. Everything else still works as before. The console shows why.`, 409)
    }
    await this.sync(row, runner)
    if (!done) return 'Added, but the server did not say whether it worked. Look at the console.'
    return broken.length ? `It is on, but ${broken.length === 1 ? 'one part' : `${broken.length} parts`} of it did not load. ${broken[0]}` : 'It is on.'
  }
}
