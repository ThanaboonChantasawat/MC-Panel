import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Item, PlayerDetails, PlayerInfo, PlayerPoint, Players as PlayerList } from '../shared/types.ts'
import { ASIDE, levelName } from './backups.ts'
import type { Db, ServerRow } from './db.ts'
import { getJson } from './download.ts'
import { UserError } from './errors.ts'
import { readProperty, setProperty } from './files.ts'
import { asList, asMap, asText, readNbt, type Nbt, type NbtMap } from './nbt.ts'
import type { Online } from './online.ts'
import type { Runner } from './runner.ts'
import { readSnbt } from './snbt.ts'
import { listZip, readZipFiles } from './zip.ts'

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
/** Bedrock names, which come through Floodgate, start with a dot */
const NAME = /^\.?[A-Za-z0-9_]{1,20}$/
const NEW_NAME = /^[A-Za-z0-9_]{3,16}$/
const MODES = ['survival', 'creative', 'adventure', 'spectator'] as const
const DIMS: Record<string, string> = { 'minecraft:overworld': 'Overworld', 'minecraft:the_nether': 'Nether', 'minecraft:the_end': 'The End', '0': 'Overworld', '-1': 'Nether', '1': 'The End' }

/** Where the game keeps player files, before and from 26.1 */
const PLACES = [['playerdata', 'stats'], ['players/data', 'players/stats']] as const

interface Named {
  uuid: string
  name: string
}
type Ask = 'op' | 'deop' | 'invite' | 'uninvite' | 'ban' | 'unban' | 'kick' | 'mode' | 'tp'

const title = (id: string) => id.replace(/^.*:/, '').replace(/[_/]/g, ' ').replace(/^./, (c) => c.toUpperCase())

/** The words of a name the player gave an item. It can be JSON text or a text map */
function plainName(v: Nbt | undefined): string | null {
  if (v === undefined) return null
  if (typeof v === 'string') {
    if (!/^["{[]/.test(v)) return v
    try {
      return plainName(JSON.parse(v))
    } catch {
      return v
    }
  }
  if (Array.isArray(v)) return v.map((x) => plainName(x) ?? '').join('')
  const m = asMap(v)
  return (asText(m.text) ?? '') + (plainName(m.extra) ?? '') || null
}

function itemOf(v: Nbt | undefined, slot?: number): Item | null {
  const m = asMap(v)
  const id = asText(m.id)
  if (!id) return null
  const parts = asMap(m.components)
  const old = asMap(m.tag)
  const enchanted = [asMap(parts['minecraft:enchantments']), asMap(asMap(parts['minecraft:enchantments']).levels)].some((e) => Object.keys(e).length) || asList(old.Enchantments).length > 0
  const from = /^([^:]+):/.exec(id)?.[1] ?? 'minecraft'
  return {
    id, name: title(id), count: Number(m.count ?? m.Count ?? 1), slot: slot ?? Number(m.Slot ?? 0), from: from === 'minecraft' ? null : title(from), enchanted,
    called: plainName(parts['minecraft:custom_name'] ?? asMap(old.display).Name),
    holds: (asList(parts['minecraft:container']).length ? asList(parts['minecraft:container']).map((x) => itemOf(asMap(x).item)) : asList(asMap(old.BlockEntityTag).Items).map((x) => itemOf(x))).filter((x) => x !== null).reduce((n, x) => n + x.count, 0),
  }
}
const itemsOf = (v: Nbt | undefined) => asList(v).map((x) => itemOf(x)).filter((x) => x !== null)
/** Slots 100 to 103 and -106 are what older files use for armor and the other hand */
const WORN = { feet: 100, legs: 101, chest: 102, head: 103, offhand: -106 }
const wornOf = (v: Nbt | undefined) => Object.entries(WORN).flatMap(([k, slot]) => itemOf(asMap(v)[k], slot) ?? [])

/** Turns a player's data into what the page shows. The same for a file and for the console's answer */
function detailsOf(d: NbtMap): Omit<PlayerDetails, 'stats' | 'at'> {
  const pos = asList(d.Pos).map((n) => Math.round(Number(n)))
  return {
    health: d.Health === undefined ? null : Math.ceil(Number(d.Health)), food: d.foodLevel === undefined ? null : Number(d.foodLevel), level: d.XpLevel === undefined ? null : Number(d.XpLevel),
    mode: MODES[Number(d.playerGameType ?? 0)] ?? 'survival', place: DIMS[String(d.Dimension)] ?? title(String(d.Dimension ?? '')), pos: pos.length === 3 ? (pos as [number, number, number]) : null,
    items: [...itemsOf(d.Inventory), ...wornOf(d.equipment)].sort((a, b) => a.slot - b.slot), ender: itemsOf(d.EnderItems),
  }
}

export class Players {
  private db: Db
  private names: string

  constructor(db: Db, names: string) {
    this.db = db
    this.names = names
  }

  private async json(row: ServerRow, file: string): Promise<(Named & Record<string, unknown>)[]> {
    try {
      const list = JSON.parse(await readFile(path.join(row.folder, file), 'utf8'))
      return Array.isArray(list) ? list.filter((e) => typeof e?.uuid === 'string' && typeof e.name === 'string').map((e) => ({ ...e, uuid: e.uuid.toLowerCase() })) : []
    } catch {
      return []
    }
  }

  private async place(row: ServerRow): Promise<{ data: string; stats: string; rel: string }> {
    const level = await levelName(row.folder)
    const [data, stats] = PLACES.find(([d]) => existsSync(path.join(row.folder, level, d))) ?? PLACES[0]
    return { data: path.join(row.folder, level, data), stats: path.join(row.folder, level, stats), rel: `${level}/${data}` }
  }

  async list(row: ServerRow, online: Online): Promise<PlayerList> {
    const [ops, invited, banned, cache] = await Promise.all(['ops.json', 'whitelist.json', 'banned-players.json', 'usercache.json'].map((f) => this.json(row, f)))
    const { data } = await this.place(row)
    const files = (await readdir(data).catch(() => [])).map((f) => /^(.*)\.dat$/.exec(f)?.[1]?.toLowerCase()).filter((u): u is string => !!u && UUID.test(u))
    // The game forgets names after a month, so the panel remembers them too
    const known = JSON.parse(this.db.get(`names:${row.id}`) ?? '{}') as Record<string, string>
    const before = JSON.stringify(known)
    for (const p of [...cache!, ...banned!, ...invited!, ...ops!, ...online.players]) known[p.uuid] = p.name
    if (JSON.stringify(known) !== before) this.db.set(`names:${row.id}`, JSON.stringify(known))
    const all = new Set([...online.players, ...ops!, ...invited!, ...banned!].map((p) => p.uuid).concat(files))
    const has = (l: Named[], u: string) => l.some((p) => p.uuid === u)
    const players = await Promise.all([...all].map(async (uuid): Promise<PlayerInfo> => {
      const s = files.includes(uuid) ? await stat(path.join(data, `${uuid}.dat`)).catch(() => null) : null
      return {
        uuid, name: known[uuid] ?? `Player ${uuid.slice(0, 8)}`, online: has(online.players, uuid), op: has(ops!, uuid), invited: has(invited!, uuid),
        banned: banned!.find((b) => b.uuid === uuid) ? String(banned!.find((b) => b.uuid === uuid)!.reason ?? '') || 'Banned' : null, seen: s?.mtime.toISOString() ?? null,
      }
    }))
    return {
      inviteOnly: (await readProperty(row.folder, 'white-list')) === 'true', checksAccounts: (await readProperty(row.folder, 'online-mode')) !== 'false',
      players: players.sort((a, b) => Number(b.online) - Number(a.online) || (b.seen ?? '').localeCompare(a.seen ?? '') || a.name.localeCompare(b.name)),
    }
  }

  async find(row: ServerRow, online: Online, uuid: string): Promise<PlayerInfo> {
    const p = UUID.test(uuid) && (await this.list(row, online)).players.find((x) => x.uuid === uuid)
    if (!p) throw new UserError('That player is not on this server’s lists.', 404)
    return p
  }

  async details(row: ServerRow, online: Online, runner: Runner, uuid: string): Promise<PlayerDetails> {
    const p = await this.find(row, online, uuid)
    const { data, stats } = await this.place(row)
    let count: Record<string, number> = {}
    try {
      count = JSON.parse(await readFile(path.join(stats, `${uuid}.json`), 'utf8')).stats['minecraft:custom'] ?? {}
    } catch {}
    const stat20 = (k: string) => Number(count[`minecraft:${k}`] ?? 0)
    const done = { hours: Math.round((stat20('play_time') || stat20('play_one_minute')) / 7200) / 10, deaths: stat20('deaths'), mobs: stat20('mob_kills') }
    if (p.online && NAME.test(p.name)) {
      const d: NbtMap = {}
      const paper = row.type === 'paper' ? 'minecraft:' : ''
      for (const key of ['Pos', 'Health', 'foodLevel', 'XpLevel', 'Dimension', 'playerGameType', 'Inventory', 'equipment', 'EnderItems']) {
        const start = `${p.name} has the following entity data: `
        const said = await runner.ask(`${paper}data get entity ${p.name} ${key}`, (m) => (m.startsWith(start) || /^(Found no elements matching|No entity was found)/.test(m) ? 'done' : null), { ms: 3000 })
        const text = said?.at(-1)
        if (!text?.startsWith(start)) continue
        try {
          d[key] = readSnbt(text.slice(start.length))
        } catch {}
      }
      return { ...detailsOf(d), stats: done, at: new Date().toISOString() }
    }
    const file = path.join(data, `${uuid}.dat`)
    const s = await stat(file).catch(() => null)
    if (!s) return { ...detailsOf({}), mode: null, stats: done, at: null }
    return { ...detailsOf(readNbt(await readFile(file))), stats: done, at: s.mtime.toISOString() }
  }

  private async look(name: string, row: ServerRow, online: Online): Promise<Named> {
    const known = (await this.list(row, online)).players.find((p) => p.name.toLowerCase() === name.toLowerCase())
    if (known) return known
    const found = await getJson<{ id?: string; name?: string }>(`${this.names}/users/profiles/minecraft/${encodeURIComponent(name)}`).catch(() => null)
    if (!found?.id || !found.name) throw new UserError(`No Minecraft account named ${name} was found. Check the spelling, or start the server first and invite them then.`, 404)
    return { name: found.name, uuid: found.id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') }
  }

  /** Lets someone in by name. While the server is on, it looks the name up itself */
  async invite(row: ServerRow, online: Online, runner: Runner, name: string): Promise<string> {
    if (!NEW_NAME.test(name)) throw new UserError('Player names have 3 to 16 letters, numbers or _.')
    if (runner.status === 'running') return this.say(runner, row, `whitelist add ${name}`)
    if (runner.alive) throw new UserError('Wait until the server is fully on or off.', 409)
    const who = await this.look(name, row, online)
    await this.edit(row, 'whitelist.json', who, true, {})
    return `${who.name} can join now.`
  }

  async inviteOnly(row: ServerRow, runner: Runner, on: boolean): Promise<void> {
    if (runner.alive && runner.status !== 'running') throw new UserError('Wait until the server is fully on or off.', 409)
    if (runner.status === 'running') await this.say(runner, row, `whitelist ${on ? 'on' : 'off'}`)
    // The game writes this line too, but older ones only when they stop
    await setProperty(row.folder, 'white-list', String(on))
  }

  async act(row: ServerRow, online: Online, runner: Runner, uuid: string, what: Ask, more: string): Promise<string> {
    const p = await this.find(row, online, uuid)
    if (runner.status === 'running') {
      if (!NAME.test(p.name)) throw new UserError('This player’s name is not known, so the server cannot be asked about them.', 409)
      return this.say(runner, row, await this.command(row, online, p, what, more))
    }
    if (runner.alive) throw new UserError('Wait until the server is fully on or off.', 409)
    if (what === 'kick' || what === 'mode' || what === 'tp') throw new UserError('This works only while the player is on.', 409)
    const who = { uuid: p.uuid, name: p.name }
    if (what === 'op' || what === 'deop') await this.edit(row, 'ops.json', who, what === 'op', { level: Number(await readProperty(row.folder, 'op-permission-level')) || 4, bypassesPlayerLimit: false })
    else if (what === 'invite' || what === 'uninvite') await this.edit(row, 'whitelist.json', who, what === 'invite', {})
    else await this.edit(row, 'banned-players.json', who, what === 'ban', { created: this.stamp(), source: 'Server', expires: 'forever', reason: this.reason(more) })
    return ''
  }

  private reason(text: string) {
    return text.replace(/[\x00-\x1f\x7f§]/g, ' ').trim().slice(0, 100) || 'Banned by an operator.'
  }
  /** The way the game writes a moment: 2026-12-30 01:02:40 +0700 */
  private stamp() {
    const d = new Date()
    const two = (n: number) => String(Math.abs(n)).padStart(2, '0')
    const z = -d.getTimezoneOffset()
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${z < 0 ? '-' : '+'}${two(Math.trunc(z / 60))}${two(z % 60)}`
  }

  private async command(row: ServerRow, online: Online, p: PlayerInfo, what: Ask, more: string): Promise<string> {
    const simple: Partial<Record<Ask, string>> = { op: 'op', deop: 'deop', invite: 'whitelist add', uninvite: 'whitelist remove', unban: 'pardon', kick: 'kick' }
    if (simple[what]) return `${simple[what]} ${p.name}`
    if (what === 'ban') return `ban ${p.name} ${this.reason(more)}`
    if (!p.online) throw new UserError(`${p.name} is not on right now.`, 409)
    if (what === 'mode') {
      if (!(MODES as readonly string[]).includes(more)) throw new UserError('Unknown game mode.')
      return `gamemode ${more} ${p.name}`
    }
    if (more === 'spawn') {
      const level = asMap(readNbt(await readFile(path.join(row.folder, await levelName(row.folder), 'level.dat'))).Data)
      const pos = asList(asMap(level.spawn).pos).length === 3 ? asList(asMap(level.spawn).pos) : [level.SpawnX, level.SpawnY, level.SpawnZ]
      if (!pos.every((n) => typeof n === 'number')) throw new UserError('The panel could not find where the world starts.')
      return `execute in minecraft:overworld run tp ${p.name} ${pos.join(' ')}`
    }
    const to = online.players.find((o) => o.uuid === more)
    if (!to || !NAME.test(to.name)) throw new UserError('That player is not on right now.', 409)
    return `tp ${p.name} ${to.name}`
  }

  private async say(runner: Runner, row: ServerRow, command: string): Promise<string> {
    const said = await runner.ask(
      row.type === 'paper' ? `minecraft:${command}` : command,
      (m) => (/^(Made|Nothing changed|Added|Removed|Banned|Unbanned|Kicked|Teleported|Set .* game mode|Whitelist is now|No player was found|No entity was found|That player|Player is (already|not)|Incorrect argument|Unknown or)/.test(m) ? 'done' : null),
      { ms: 4000, hide: false, needEnd: false },
    )
    const text = said?.at(-1) ?? ''
    if (/^(No player|No entity|That player does not exist|Incorrect|Unknown)/.test(text)) throw new UserError(text.endsWith('.') ? text : `${text}.`, 409)
    return text
  }

  private async edit(row: ServerRow, file: string, who: Named, add: boolean, more: object) {
    const full = path.join(row.folder, file)
    let list: Named[] = []
    try {
      list = JSON.parse(await readFile(full, 'utf8'))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new UserError(`${file} is damaged, so it was not changed.`)
    }
    const next = list.filter((p) => String(p.uuid).toLowerCase() !== who.uuid)
    if (add) next.push({ uuid: who.uuid, name: who.name, ...more })
    await writeFile(`${full}.part`, JSON.stringify(next, null, 2))
    await rename(`${full}.part`, full)
  }

  // Lost items

  /** Backups that hold this player's file, with what they carried then */
  async points(row: ServerRow, uuid: string): Promise<PlayerPoint[]> {
    if (!UUID.test(uuid)) throw new UserError('Unknown player.', 404)
    const out: PlayerPoint[] = []
    let last = ''
    for (const b of this.db.backups(row.id)) {
      if (out.length >= 8) break
      const data = await this.inBackup(b, uuid).catch(() => null)
      if (!data) continue
      const { items, ender, level, health } = detailsOf(readNbt(data))
      const same = JSON.stringify([items, ender, level])
      // Several backups in a row with the same things are one choice
      if (same === last) continue
      last = same
      out.push({ backup: b.id, made: b.made, name: b.name, items, ender, level, health })
    }
    return out
  }

  private async inBackup(b: { path: string; kind: string; level: string }, uuid: string): Promise<Buffer | null> {
    const names = PLACES.map(([d]) => `${b.level}/${d}/${uuid}.dat`)
    if (b.kind === 'aside') {
      for (const n of names) {
        const f = await readFile(path.join(b.path, n)).catch(() => null)
        if (f) return f
      }
      return null
    }
    if (!(await listZip(b.path)).some((f) => names.includes(f.name))) return null
    return [...(await readZipFiles(b.path, (n) => names.includes(n), 16 * 1024 ** 2)).values()][0] ?? null
  }

  /** Puts back one player's file. The one from now is kept beside the worlds that were set aside */
  async giveBack(row: ServerRow, uuid: string, backup: string) {
    if (!UUID.test(uuid)) throw new UserError('Unknown player.', 404)
    const b = this.db.backups(row.id).find((x) => x.id === backup)
    const data = b && (await this.inBackup(b, uuid).catch(() => null))
    if (!data) throw new UserError('That backup no longer has this player.', 404)
    readNbt(data)
    const { data: dir } = await this.place(row)
    const file = path.join(dir, `${uuid}.dat`)
    await mkdir(dir, { recursive: true })
    if (existsSync(file)) {
      const keep = path.join(row.folder, ASIDE, 'players')
      await mkdir(keep, { recursive: true })
      await copyFile(file, path.join(keep, `${uuid} ${new Date().toISOString().replace(/[:.]/g, '-')}.dat`))
    }
    const part = path.join(dir, `.${randomUUID()}`)
    await writeFile(part, data)
    await rename(part, file)
  }
}
