import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ConfigFile, ConfigFound, ConfigHit, ConfigItem, ServerType } from '../shared/types.ts'
import { levelName } from './backups.ts'
import type { Db, ServerRow } from './db.ts'
import { UserError } from './errors.ts'
import { applyChanges, formatOf, scan, type Change, type Format } from './formats.ts'

const READABLE = /\.(properties|toml|json5?|ya?ml|cfg|conf|ini|txt|snbt|js)$/i
const MAX_BYTES = 1024 * 1024
const MAX_FILES = 4000
const TOP = ['server.properties', 'bukkit.yml', 'spigot.yml', 'commands.yml', 'user_jvm_args.txt']
/** Kept by the game itself and shown on other pages */
const SKIP = /(^|\/)(usercache|ops|whitelist|banned-players|banned-ips)\.json$|\/(libs|libraries|cache|data|userdata|logs|backups?|lang|translations?)\//i

type Held = { changes: Change[] } | { text: string }
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)

/**
 * What happens to a change made while the server is on. now: a command does it. maybe: the loader reads the file again,
 * and the mod decides. restart: the change waits here, because a server writes some of its files again when it stops
 */
function when(type: ServerType, version: string, file: string, id?: string): ConfigItem['when'] {
  if (file === 'server.properties') return id && live(id, '') !== null ? 'now' : 'restart'
  // NeoForge 1.21.1 was reported to hang on stop after such a reload (their issue 1626), so there it waits
  if (type === 'forge' && /\.toml$/i.test(file) && /^config\/|\/serverconfig\//.test(file)) return 'maybe'
  return 'restart'
}

/** The console command that does the same as a line in server.properties, or null */
export function live(id: string, value: unknown): string | null {
  const [key] = JSON.parse(id) as string[]
  if (key === 'difficulty') return `difficulty ${value}`
  if (key === 'white-list') return `whitelist ${value ? 'on' : 'off'}`
  return null
}

type Owners = { name: string; ids: string[] }[]
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
/** Which mod a file belongs to: the longest mod ID that the path begins with, such as xaerominimap for xaero/minimap/client.json */
export function ownerOf(file: string, mods: Owners): string | null {
  const inside = /^(?:config|defaultconfigs|plugins|kubejs\/config|.+?\/serverconfig)\/(.+)$/.exec(file)?.[1]
  if (!inside) return null
  const starts = new Set<string>()
  let sum = ''
  for (const part of inside.replace(/\.[a-z0-9]+$/i, '').split(/[^A-Za-z0-9]+/)) if (part) starts.add((sum += part.toLowerCase()))
  let best: { name: string; size: number } | null = null
  for (const m of mods) for (const id of m.ids.map(squash)) if (id && starts.has(id) && id.length > (best?.size ?? 0)) best = { name: m.name, size: id.length }
  return best?.name ?? null
}

/** Finds, reads and changes the settings files of servers */
export class Configs {
  private db: Db
  private dir: string

  constructor(db: Db, dataDir: string) {
    this.db = db
    this.dir = path.join(dataDir, 'config-undo')
  }

  private held(id: string): Record<string, Held> {
    return JSON.parse(this.db.get(`held:${id}`) ?? '{}')
  }
  private setHeld(id: string, held: Record<string, Held>) {
    if (Object.keys(held).length) this.db.set(`held:${id}`, JSON.stringify(held))
    else this.db.unset(`held:${id}`)
  }
  private previous(id: string, file: string) {
    return path.join(this.dir, id, `${hashOf(file)}.txt`)
  }

  async list(row: ServerRow, mods: Owners = []): Promise<(ConfigItem & { format: Format })[]> {
    const names: string[] = TOP.filter((t) => existsSync(path.join(row.folder, t)))
    const walk = async (rel: string, depth: number) => {
      for (const e of await readdir(path.join(row.folder, rel), { withFileTypes: true }).catch(() => [])) {
        const name = `${rel}/${e.name}`
        if (names.length >= MAX_FILES) return
        if (e.isDirectory() && depth < 6 && !SKIP.test(`${name}/`)) await walk(name, depth + 1)
        else if (e.isFile() && READABLE.test(e.name) && !SKIP.test(name) && !(e.name.endsWith('.js') && !rel.startsWith('kubejs'))) names.push(name)
      }
    }
    for (const top of ['config', 'defaultconfigs', 'kubejs/config', `${await levelName(row.folder).catch(() => 'world')}/serverconfig`]) await walk(top, 0)
    for (const p of await readdir(path.join(row.folder, 'plugins'), { withFileTypes: true }).catch(() => [])) if (p.isDirectory()) await walk(`plugins/${p.name}`, 1)
    const held = this.held(row.id)
    const items = await Promise.all(
      names.map(async (file): Promise<(ConfigItem & { format: Format }) | null> => {
        const s = await stat(path.join(row.folder, file)).catch(() => null)
        return s && s.size <= MAX_BYTES ? { file, mod: ownerOf(file, mods), format: formatOf(file), held: file in held, when: when(row.type, row.version, file) } : null
      }),
    )
    return items.filter((i) => i !== null)
  }

  /** The file's full path, after checking that it is one the panel offers and really lies inside the server folder */
  private async find(row: ServerRow, file: string): Promise<string> {
    if (!(await this.list(row)).some((i) => i.file === file)) throw new UserError('That file is not there any more. Reload the page.', 404)
    const full = await realpath(path.join(row.folder, file))
    if (!full.startsWith((await realpath(row.folder)) + path.sep)) throw new UserError('This file points outside the server folder, so it is left alone.', 403)
    return full
  }

  private async text(full: string): Promise<string> {
    const b = await readFile(full)
    if (b.includes(0)) throw new UserError('This is not a text file.', 415)
    const text = b.toString('utf8')
    if (text.includes('\uFFFD') && !b.includes(Buffer.from('\uFFFD'))) throw new UserError('This file uses an old text encoding that the panel would damage. Change it on the laptop.', 415)
    return text
  }

  /** The file as it will be once waiting changes are written */
  private merge(file: string, text: string, held: Held | undefined): string {
    if (!held) return text
    return 'text' in held ? held.text : applyChanges(formatOf(file), text, held.changes)
  }

  /** The text is only given when it is asked for or needed, because it may hold secrets */
  async read(row: ServerRow, file: string, asText: boolean): Promise<ConfigFile> {
    const full = await this.find(row, file)
    const disk = await this.text(full)
    const held = this.held(row.id)[file]
    let text = disk
    try {
      text = this.merge(file, disk, held)
    } catch {}
    const format = formatOf(file)
    let entries: ConfigFile['entries'] = null
    let problem: string | null = null
    try {
      if (format !== 'text') entries = scan(format, text).map(({ start: _, end: __, ...e }) => ({ ...e, when: when(row.type, row.version, file, e.id) }))
    } catch (e) {
      problem = `This file could not be shown as a form. ${(e as Error).message}`
    }
    return { file, mod: null, format, text: asText || !entries ? text : '', hash: hashOf(disk), entries, problem, held: !!held, when: when(row.type, row.version, file), undo: existsSync(this.previous(row.id, file)) }
  }

  /**
   * Saves changes. Gives the console commands that make them work at once. When the server is on and the change has to
   * wait, it is kept in the panel and written after the server stops
   */
  async save(row: ServerRow, file: string, hash: string, change: Held, on: boolean): Promise<{ commands: string[]; waits: boolean }> {
    const full = await this.find(row, file)
    const disk = await this.text(full)
    if (hashOf(disk) !== hash) throw new UserError('This file was changed by something else since you opened it. Reload it, then make your change again.', 409)
    const all = this.held(row.id)
    const before = all[file]
    const next = this.merge(file, this.merge(file, disk, before), change)
    if ('text' in change) {
      if (Buffer.byteLength(change.text) > MAX_BYTES) throw new UserError('This text is too long.')
      try {
        scan(formatOf(file), change.text)
      } catch (e) {
        throw new UserError(`This was not saved, because the game could not read it. ${(e as Error).message}`)
      }
    }
    const commands = on && 'changes' in change && file === 'server.properties' ? change.changes.map((c) => live(c.id, c.value)).filter((c) => c !== null) : []
    if (!on || when(row.type, row.version, file) === 'maybe') {
      delete all[file]
      this.setHeld(row.id, all)
      await this.put(row.id, file, full, disk, next)
      return { commands, waits: false }
    }
    // Changes to single values are kept as such, because the server may write the file again before it stops
    all[file] = 'changes' in change && (!before || 'changes' in before) ? { changes: [...(before?.changes ?? []).filter((c) => !change.changes.some((n) => n.id === c.id)), ...change.changes] } : { text: next }
    this.setHeld(row.id, all)
    return { commands, waits: !('changes' in change) || commands.length < change.changes.length }
  }

  private async put(id: string, file: string, full: string, old: string, next: string) {
    if (old === next) return
    const back = this.previous(id, file)
    await mkdir(path.dirname(back), { recursive: true })
    await writeFile(back, old)
    // A crash halfway must not leave half a file
    await writeFile(`${full}.part`, next)
    await rename(`${full}.part`, full).catch(async () => writeFile(full, next))
  }

  /** Swaps the file with its previous copy. Doing it twice brings the change back */
  async undo(row: ServerRow, file: string, on: boolean) {
    const full = await this.find(row, file)
    const all = this.held(row.id)
    if (all[file]) {
      delete all[file]
      return this.setHeld(row.id, all)
    }
    const old = await readFile(this.previous(row.id, file), 'utf8').catch(() => {
      throw new UserError('There is nothing to undo for this file.', 404)
    })
    if (on && when(row.type, row.version, file) !== 'maybe') {
      all[file] = { text: old }
      return this.setHeld(row.id, all)
    }
    await this.put(row.id, file, full, await this.text(full), old)
  }

  /** Writes the changes that waited for the server to stop. Gives a line for the console for each file */
  async flush(row: ServerRow): Promise<string[]> {
    const all = this.held(row.id)
    const said: string[] = []
    for (const [file, held] of Object.entries(all)) {
      try {
        const full = await this.find(row, file)
        const disk = await this.text(full)
        await this.put(row.id, file, full, disk, this.merge(file, disk, held))
        said.push(`Saved your changes to ${file}.`)
      } catch (e) {
        said.push(`Your changes to ${file} could not be saved. ${e instanceof UserError ? e.message : String(e)}`)
      }
    }
    this.db.unset(`held:${row.id}`)
    return said
  }

  /**
   * Looks through every file, by mod. Files that are called what was searched for come first. Words may be split between
   * the mod and the setting, as in "waystones cooldown". Secrets are never shown
   */
  async search(row: ServerRow, words: string, mods: Owners = []): Promise<ConfigFound[]> {
    const want = words.toLowerCase().split(/\s+/).filter(Boolean)
    if (!want.length) return []
    const files = (await this.list(row, mods)).map((f) => {
      const title = `${f.file.replace(/^(config|defaultconfigs)\//, '')} ${f.mod ?? ''}`.toLowerCase()
      return { ...f, rest: want.filter((w) => !title.includes(w)) }
    })
    files.sort((a, b) => a.rest.length - b.rest.length)
    const found: ConfigFound[] = []
    let left = 200
    for (const { file, mod, format, rest } of files) {
      if (!rest.length) {
        found.push({ file, mod, named: true, hits: [] })
        continue
      }
      if (left <= 0) break
      const fits = (s: string) => rest.every((w) => s.includes(w))
      const text = await this.text(path.join(row.folder, file)).catch(() => '')
      if (!fits(text.toLowerCase()) && format !== 'properties') continue
      let entries
      try {
        entries = format === 'text' ? null : scan(format, text)
      } catch {
        entries = null
      }
      const hits: ConfigHit[] = []
      if (entries) {
        for (const e of entries) if (fits(`${e.key} ${e.key.replace(/([a-z])([A-Z])|[-_]/g, '$1 $2')} ${e.label ?? ''} ${e.section} ${e.help ?? ''} ${e.secret ? '' : e.value}`.toLowerCase())) hits.push({ id: e.id, name: e.label ?? e.key, section: e.section, value: e.secret ? 'hidden' : String(e.value).slice(0, 100) })
      } else {
        const line = text.split('\n').find((l) => fits(l.toLowerCase()) && !/pass|secret|token/i.test(l))
        if (line) hits.push({ id: null, name: line.trim().slice(0, 120), section: '', value: '' })
      }
      if (hits.length) found.push({ file, mod, named: false, hits: hits.slice(0, left) })
      left -= hits.length
    }
    return found
  }
}
